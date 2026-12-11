import { unlinkSync } from 'fs'
import { join, dirname } from 'path'
import { Plur, embed, suppressionProblem, semanticSearchNotice, semanticSearchProblem, describeHeldClaims, PLUR_PACKAGE, UPDATE_COMMAND, extractMetaEngrams, validateMetaEngram, confidenceBand, generateProfile, getProfileForInjection, selectModelForOperation, getCachedUpdateCheck, checkForUpdate, updateCheckOffline, formatUpdateCheckFailure, minorVersionsBehind, scanForTensions, CapabilityCanary, NO_SESSION, findProjectConfigPath, readProjectConfigFromPath, isSharedScope, resolveRerankerName, getReranker, classifyRerankerFailure, modelCacheFolder, SUGGEST_DISPLAY_MIN_CONFIDENCE, mcpRemoteWarningLine, doctorRemoteRemediation, normalizeEndpointUrl, REMOTE_STATUS_TTL_MS, PROBE_CLEARABLE_STATES, summariseProvenance, formatLayer3, renderProvenanceSummary, type LearnContext, describeOutboxForSession, flushAfterFailedSync, summarizeOutbox, type OutboxSummary, folderMapProblem, type FolderMapProblem, tokenEnvUnsetDetail, tokenEnvUnsetFix, resolveRecallDeadlineMs, loadConfig, dropProfileOf, historyQuotes, loadProfileCache, withoutForgottenText, parseReaders, serveMarkFields, serveMarks, serveMarkText, plurRoot, findCheckpoint, linkedSessionKeys, describeLeftovers, PACK_TRUST_NOTE, perSaveRecordsProblem } from '@plur-ai/core'
import { folderMapAdvice } from './folder-map-advice.js'
import { fitSessionStartResponse, sessionStartPage, collapseFlushWarnings } from './session-start-budget.js'
import type { LlmFunction, MetaField, TensionStatus, RerankerEvalResult, HistoryEvent, Receipt, RemoteStoreStatusEntry, RecallRemoteReport, RemoteOnlyStatus } from '@plur-ai/core'
import { RemoteOnlyWriteError, remoteOnlySessionLine, remoteOnlyUnservedNotice, WARM_REMOTE_RECALL_TIMEOUT_MS } from '@plur-ai/core'
import { namedStore, PinDeniedError, pinRequestOf, WriteRefusedError } from '@plur-ai/core'
import { ExtensionRefusedError, heldBy } from '@plur-ai/core'
import { changeWarnings, learnContextContent, refusalError } from '@plur-ai/core'
import { enterpriseRecoveryHint } from '@plur-ai/core'
import { emitCheckpoint, signWithActorKey, keysDirFor } from '@plur-ai/core'
import { escapedText, plurCommand, trustCommand, SCOPE_GRAMMAR } from '@plur-ai/core'
import { anchorManifest, notaryClaim, EXPERIMENTAL_NOTE } from '@plur-ai/gateway'
import { makeHttpLlm, llmFromEnv } from '@plur-ai/gateway/harness'
import { recordTelemetry } from './telemetry.js'
import { VERSION } from './version.js'
import { startBackgroundDiscovery, discoverySummary, discoveryWarnings, serverEndpointKeys, isDiscoveryEnabled } from './background-discovery.js'
import { z } from 'zod'

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

// security audit 2026-11-06: llm_base_url is agent-supplied; memory goes only to loopback or a URL in llm.base_urls
function makeAgentLlm(plur: Plur, baseUrl: string, apiKey: string, model?: string): LlmFunction {
  let u: URL | null = null
  try { u = new URL(baseUrl) } catch { /* refused below */ }
  const allowed = !!u && (u.protocol === 'http:' || u.protocol === 'https:') && (isLoopbackHost(u.hostname)
    || (loadConfig(join(plur.storageRoot, 'config.yaml')).llm?.base_urls ?? []).some(x => normalizeEndpointUrl(x) === normalizeEndpointUrl(baseUrl)))
  if (!allowed) {
    throw new Error('llm_base_url is not an endpoint you configured, so nothing was sent. Memory is sent only to a ' +
      'loopback model or to a base URL listed under llm.base_urls in PLUR\'s config.yaml (edit that file yourself to add one).')
  }
  return makeHttpLlm(baseUrl, apiKey, model)
}

export interface ToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface ToolDefinition {
  name: string
  description: string
  inputSchema: { type: 'object'; [key: string]: unknown }
  annotations?: ToolAnnotations
  handler: (args: Record<string, unknown>, plur: Plur) => Promise<unknown>
}

/**
 * Render an observation age as a short human suffix.
 *
 * Doctor lines that report a cached outcome must say WHEN it was observed, so
 * "timeout 3h ago" reads as a record of a past call the operator can weigh
 * against the live probe beside it, not as a present-tense fact.
 */
function formatAge(ageMs: number | undefined): string {
  if (typeof ageMs !== 'number' || !Number.isFinite(ageMs)) return '(age unknown)'
  const s = Math.floor(ageMs / 1000)
  if (s < 10) return 'just now'
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

/**
 * Attach per-host remote degradation (non-ok or `dropped_scopes`) as a structured block plus ONE prose `warning`
 * line from the shared core table. Healthy hosts attach nothing.
 */
/**
 * Report what the remote leg did for THIS call (`remote`) and whether results are complete. Added fields only;
 * `remote_stores` stays the per-process latest outcome per host.
 */
function attachRecallReport(
  response: Record<string, unknown>,
  meta: { remote?: RecallRemoteReport; results_complete?: boolean; local_complete?: boolean },
): void {
  const remote: RecallRemoteReport = meta.remote ?? { state: 'not_dialed', hosts: [] }
  response.remote = remote
  response.results_complete = meta.results_complete ?? true
  const notes: string[] = []
  if (meta.local_complete === false) {
    notes.push('Local search did not finish within the recall deadline — results are incomplete; retrying is fine.')
  }
  if (remote.hosts.some(h => h.detail === 'recall_deadline')) {
    notes.push('The server did not answer within the recall deadline — results may be missing team engrams this call.')
  }
  if (notes.length > 0) {
    const line = notes.join(' ')
    response.warning = typeof response.warning === 'string' && response.warning.length > 0
      ? `${response.warning} ${line}`
      : line
  }
}

function attachRemoteStoreDegradation(response: Record<string, unknown>, plur: Plur): void {
  let status: RemoteStoreStatusEntry[]
  try {
    // `freshOnly`: this block speaks in the present tense ("serving local
    // only"), so it may only report observations recent enough to still
    // describe now. The outcome map is written only by hosts a recall dialed,
    // and most tools that reach here dial nothing — without the age bound, one
    // early failure would stamp a degradation warning onto every later response
    // for the life of the process.
    status = plur.remoteStoreStatus({ freshOnly: true })
  } catch {
    return // surfacing must never break the tool response
  }
  const degraded = status.filter(s => s.status !== 'ok' || (s.dropped_scopes?.length ?? 0) > 0)
  if (degraded.length === 0) return
  response.remote_stores = degraded.map(s => ({
    host: s.host,
    status: s.status,
    ...(s.dropped_scopes && s.dropped_scopes.length > 0 ? { dropped_scopes: s.dropped_scopes } : {}),
  }))
  const line = `Remote store degradation — ${degraded.map(s => mcpRemoteWarningLine(s)).join(' ')}`
  response.warning = typeof response.warning === 'string' && response.warning.length > 0
    ? `${response.warning} ${line}`
    : line
}

/** The `visibility` input of the tools that save through plur_learn's path; plur_learn itself explains it in full. */
const VISIBILITY_INPUT = {
  type: 'string',
  enum: ['private', 'public', 'template'],
  description: 'As on plur_learn. An explicit "private" keeps the memory on this machine, also in a team scope; omitted, a team-scope memory goes to the team store. "public" only when the user said it may be shared.',
}

/** Most ids plur_get takes in one call. */
const GET_MAX_IDS = 50

/**
 * The canonical `plur_recall` handler.
 *
 * Hoisted out of the tool literal: budget capping, episode expansion, the
 * hybrid-degraded warning and the reranker surfacing all live here once.
 */
/** The session-end upload outlived its 20 s budget; the upload itself is not cancelled. */
class AnchorTimeout extends Error {
  constructor() { super('the gateway did not answer within 20 s') }
}

/**
 * Record what a lookup returned for the session manifest: after the reply, and
 * only when a session resolves. See {@link recallHandler}.
 */
function recordLookup(plur: Plur, args: Record<string, unknown>, ids: string[], query: string): void {
  try {
    const record = { session_id: _resolveInjectionSession(args), ids, query }
    setImmediate(() => { try { plur.recordRecall(record) } catch { /* best-effort */ } })
  } catch { /* best-effort */ }
}

/**
 * plur_recall, with what it returned recorded for the session manifest:
 * ids and a query hash, only when a session resolves. Recording is
 * best-effort and never changes the reply.
 *
 * The session is resolved now, the write happens after the reply: the history
 * append takes the chain lock (which busy-waits under contention) and fsyncs,
 * and neither may hold up a recall.
 */
const recallHandler: ToolDefinition['handler'] = async (args, plur) => {
  const result = await recallHandlerInner(args, plur)
  try {
    const res = result as { results?: Array<{ id?: unknown }> }
    const ids = (res.results ?? []).map(r => r.id).filter((id): id is string => typeof id === 'string')
    const record = {
      session_id: _resolveInjectionSession(args),
      ids,
      query: String(args.query ?? ''),
      source: ((args.mode as string | undefined) === 'keyword' ? 'recall' : 'recall_hybrid') as 'recall' | 'recall_hybrid',
      injection_id: (result as { injection_id?: string }).injection_id,
    }
    setImmediate(() => {
      try { plur.recordRecall(record) } catch { /* recording what was returned must never fail the recall */ }
    })
  } catch { /* recording what was returned must never fail the recall */ }
  return result
}

/** What a caller tells extensions. Passed to them as given; PLUR neither reads nor stores it. */
const HINTS_INPUT = { type: 'object', description: 'Values for installed extensions, passed to them as given (e.g. { "shape": "lookup" }). PLUR itself ignores them.' }
const hintsOf = (args: Record<string, unknown>): { hints?: Record<string, unknown> } =>
  args.hints !== null && typeof args.hints === 'object' && !Array.isArray(args.hints) ? { hints: args.hints as Record<string, unknown> } : {}

/** The id a later rating can name, and what extensions returned and did. */
function extensionFields(r: { injection_id?: string; extensions?: unknown }): Record<string, unknown> {
  return { ...(r.injection_id ? { injection_id: r.injection_id } : {}), ...(r.extensions ? { extensions: r.extensions } : {}) }
}

/** What a save says when an extension held it, and what extensions returned. */
function saveExtensionFields(engram: object, plur: Plur): Record<string, unknown> {
  const held = heldBy(engram)
  const extensions = plur.extensionsOf(engram)
  return {
    ...(extensions ? { extensions } : {}),
    ...(held ? { held_by: held, warning: `The extension "${held}" holds this for review: it is saved as a draft and is not loaded automatically. Tell the user it is waiting for them.` } : {}),
  }
}

const recallHandlerInner: ToolDefinition['handler'] = async (args, plur) => {
  // The deadline starts HERE, before this handler awaits anything (workspace
  // resolution asks the client for its roots), so the reply is bounded end to
  // end, not from the moment core starts.
  const deadline_at = Date.now() + resolveRecallDeadlineMs()
  const mode = (args.mode as string | undefined) ?? 'hybrid'
  if (mode === 'keyword') {
    // `recall()` is async; without the `await`, `results` is a Promise and
    // `.map` below throws.
    const kwMeta = await plur.recallWithMeta(args.query as string, {
      scope: args.scope as string | undefined,
      domain: args.domain as string | undefined,
      limit: args.limit as number | undefined,
      include_replaced: args.include_replaced === true,
      remote_timeout_ms: 2000, // MCP recall remote budget
      deadline_at,
      session_id: _resolveInjectionSession(args),
      trigger: 'tool', // #1973: the agent called a tool
      ...hintsOf(args),
      // The session default scope (including mid-session plur_session_scope
      // changes) establishes the remote dialing org context when no explicit
      // scope filter is passed. Same rule as writes: not exactly one open
      // session and no id → NO_SESSION, never the process slot the
      // last-started session owns. With no session default of its own, the
      // workspace's scope — the one resolver writes use.
      session: await _readSession(args, plur),
      context_scopes: await _readContextScopes(args),
    })
    const results = kwMeta.engrams
    const response: Record<string, unknown> = {
      results: results.map(e => {
        // Waiting for review, replaced by: said in the text the agent reads and as fields.
        const annotation = serveMarkText(e)
        const raw = e as any
        // Surface measured_under so callers can see the measurement context.
        const measuredUnder: Record<string, string> | undefined = raw.measured_under
        const measuredAnnotation = measuredUnder
          ? ' [measured under: ' + Object.entries(measuredUnder)
              .filter(([, v]) => v != null)
              .map(([k, v]) => `${k}=${v}`)
              .join(', ') + ']'
          : ''
        return {
          // The id plur_learn returned for this engram: a team row keeps
          // its store prefix (`ENG-<PREFIX>-…`), so it never shares an id with
          // a local engram minted the same day, and forget/feedback/pin route
          // it to its store. A local engram's id has no prefix.
          id: e.id,
          statement: e.statement + annotation + measuredAnnotation,
          type: e.type,
          scope: e.scope,
          domain: e.domain,
          retrieval_strength: e.activation.retrieval_strength,
          // SAME FACT, not same record. A stable SHA-256 of the normalized
          // statement: two engrams sharing it assert the same thing, in
          // different stores or under different ids. Use it to match across
          // stores and to spot a restatement you already hold — NOT as an
          // identifier. Statements mutate (UPDATE, MERGE, procedure
          // evolution), so this changes when the content does; `id` is what
          // stays fixed.
          content_hash: (e as { content_hash?: string }).content_hash,
          ...(measuredUnder ? { measured_under: measuredUnder } : {}),
          ...serveMarkFields(e),
        }
      }),
      count: results.length,
      ...extensionFields(kwMeta),
      mode: 'keyword',
    }
    attachRemoteStoreDegradation(response, plur)
    attachRecallReport(response, kwMeta)
    return response
  }
  // mode === 'hybrid' (default)
  const budget = args.budget as { max_tokens?: number; max_results?: number } | undefined
  const cap = budget?.max_results ?? (args.limit as number | undefined) ?? 20
  // When a max_results budget is set, fetch one extra so we can detect
  // whether the store had more results than the cap without over-fetching.
  // Without this, the search layer already caps at `cap` before we can
  // compare, so `results.length > cap` would always be false.
  const fetchLimit = budget?.max_results != null ? cap + 1 : cap
  const meta = await plur.recallHybridWithMeta(args.query as string, {
    scope: args.scope as string | undefined,
    domain: args.domain as string | undefined,
    limit: fetchLimit,
    include_replaced: args.include_replaced === true,
    remote_timeout_ms: 2000, // MCP recall remote budget
    deadline_at,
    session_id: _resolveInjectionSession(args),
    trigger: 'tool', // #1973: the agent called a tool
    ...hintsOf(args),
    // The session default scope (including mid-session plur_session_scope
    // changes) establishes the remote dialing org context when no explicit
    // scope filter is passed. Same rule as writes, and the same workspace
    // scope when the session has no default.
    session: await _readSession(args, plur),
    context_scopes: await _readContextScopes(args),
  })
  // Opt-in, content-free engagement counter (default-off; no query text).
  recordTelemetry('recall')
  // The failed-recall miss signal is emitted from the core
  // recallHybridWithMeta() this handler delegates to — it fires once there
  // for ALL consumers (MCP, claw, CLI, direct API), so do NOT re-emit here and
  // double-count. It is opt-in/default-off and ships only a query fingerprint
  // hash + scope/domain + timestamp, never raw text.
  const truncatedByCount = budget?.max_results != null && meta.engrams.length > cap
  let truncated = truncatedByCount
  let boundedResults = truncatedByCount ? meta.engrams.slice(0, cap) : meta.engrams
  if (budget?.max_tokens) {
    let tokenCount = 0
    const withinBudget = []
    for (const e of boundedResults) {
      const tokens = Math.ceil(e.statement.length / 4) + 20
      if (tokenCount + tokens > budget.max_tokens) { truncated = true; break }
      withinBudget.push(e)
      tokenCount += tokens
    }
    boundedResults = withinBudget
  }
  const includeEpisodes = args.include_episodes === true
  const response: Record<string, unknown> = {
    results: boundedResults.map(e => {
      const raw = e as any
      const annotation = serveMarkText(e)
      // Surface measured_under so callers can see the measurement context.
      const measuredUnder: Record<string, string> | undefined = raw.measured_under
      const measuredAnnotation = measuredUnder
        ? ' [measured under: ' + Object.entries(measuredUnder)
            .filter(([, v]) => v != null)
            .map(([k, v]) => `${k}=${v}`)
            .join(', ') + ']'
        : ''
      const base: Record<string, unknown> = {
        id: e.id, // same id plur_learn returned — see the keyword branch
        statement: e.statement + annotation + measuredAnnotation,
        type: e.type,
        scope: e.scope,
        domain: e.domain,
        retrieval_strength: e.activation.retrieval_strength,
        // Same fact, not same record — see the note on the other recall
        // formatter. Both shapes carry it or an agent gets it only sometimes.
        content_hash: raw.content_hash,
        ...(measuredUnder ? { measured_under: measuredUnder } : {}),
        ...serveMarkFields(e),
      }
      if (includeEpisodes && raw.episode_ids?.length > 0) {
        const episodes = plur.timeline({ search: '' })
        base.episodes = episodes
          .filter((ep: any) => raw.episode_ids.includes(ep.id))
          .map((ep: any) => ({ id: ep.id, summary: ep.summary, timestamp: ep.timestamp }))
      }
      return base
    }),
    count: boundedResults.length,
    ...extensionFields(meta),
    truncated,
    mode: meta.mode,
  }
  if (meta.mode === 'hybrid-degraded') {
    // Say why, by cause — a model that is simply not downloaded yet is not an
    // "unavailable embedding layer". The reason's message is already a whole
    // sentence with its next step.
    response.warning = meta.degraded_reason
      ? (meta.embedderError ?? meta.degraded_reason)
      : `Embedding layer unavailable — results are BM25-only. Run plur_doctor for diagnosis. Last error: ${meta.embedderError ?? 'unknown'}`
  }
  // Forwarded whenever set: a reranker cut by the deadline keeps mode
  // 'hybrid' but is still a degraded answer.
  if (meta.degraded_reason) response.degraded_reason = meta.degraded_reason
  // Reranker non-engagement surfacing. When PLUR_RERANKER requests
  // reranking, report how many candidates the cross-encoder actually
  // re-scored — and if it never engaged on a non-empty result set, say
  // so in the response rather than in a stderr warning nobody reads.
  // The caller believes reranking is on; RRF-only results must not be
  // silently mislabeled.
  if (resolveRerankerName() !== 'off') {
    response.reranked = meta.reranked ?? 0
    const rr = plur.rerankerStatus()
    if (boundedResults.length > 0 && (meta.reranked ?? 0) === 0 && rr.lastError) {
      const corruptNote = rr.lastErrorKind === 'corrupt-cache'
        ? ' The model cache looks corrupt (truncated download) — purge and re-download, see plur_doctor.'
        : ''
      response.reranker_warning = `PLUR_RERANKER is set but the reranker did not engage — results are RRF-only (fusion order, no cross-encoder rerank).${corruptNote} Last error: ${rr.lastError}. Run plur_doctor for diagnosis.`
    }
  }
  // Per-host remote degradation — attached only when non-ok.
  attachRemoteStoreDegradation(response, plur)
  attachRecallReport(response, meta)
  return response
}

// Recursive JSON-Schema → Zod converter for tool input validation. Shared by
// the server's CallToolRequestSchema handler and plur_admin's dispatch handler,
// so there is one validator, not two copies that can drift.
function jsonSchemaPropToZod(prop: any): z.ZodTypeAny {
  if (!prop || typeof prop !== 'object') return z.unknown()
  const variants = (prop.anyOf as any[] | undefined) ?? (prop.oneOf as any[] | undefined)
  if (Array.isArray(variants) && variants.length > 0) {
    const zodVariants = variants.map(jsonSchemaPropToZod)
    if (zodVariants.length === 1) return zodVariants[0]
    return z.union(zodVariants as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]])
  }
  if (prop.type === 'string') return prop.enum ? z.enum(prop.enum) : z.string()
  if (prop.type === 'number' || prop.type === 'integer') return z.number()
  if (prop.type === 'boolean') return z.boolean()
  if (prop.type === 'array') {
    const itemSchema = prop.items ? jsonSchemaPropToZod(prop.items) : z.unknown()
    return z.preprocess((val) => {
      if (typeof val !== 'string') return val
      const trimmed = val.trim()
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed)
          return Array.isArray(parsed) ? parsed : val
        } catch {
          return val
        }
      }
      // A bare string for an array param. Two item shapes, two rules:
      //  - `items: {type: 'string'}` (tag-like lists: `tags`, …): split on
      //    commas, so `tags: "a, b"` works.
      //  - union items that ACCEPT a string (`anyOf`/`oneOf`, e.g.
      //    `engram_suggestions`): each item is a free-text statement, so
      //    the string is ONE item, `[string]`. Comma-splitting would turn
      //    "Use pnpm, not npm" into two engrams, one of them the inverted
      //    "not npm". Several items still arrive as a JSON-stringified array
      //    (handled above).
      const items = prop.items as any
      const itemVariants = (items?.anyOf as any[] | undefined) ?? (items?.oneOf as any[] | undefined)
      if (items?.type === 'string') {
        return trimmed.length === 0 ? [] : trimmed.split(',').map((s: string) => s.trim()).filter((s: string) => s.length > 0)
      }
      if (Array.isArray(itemVariants) && itemVariants.some((v: any) => v?.type === 'string')) {
        return trimmed.length === 0 ? [] : [trimmed]
      }
      return val
    }, z.array(itemSchema))
  }
  if (prop.type === 'object' && prop.properties) {
    const shape: Record<string, z.ZodTypeAny> = {}
    for (const [k, p] of Object.entries(prop.properties) as [string, any][]) {
      const field = jsonSchemaPropToZod(p)
      shape[k] = prop.required?.includes(k) ? field : field.optional()
    }
    return z.object(shape).passthrough()
  }
  return z.unknown()
}

/** The value-type names zod 3 used in "Expected X, received Y". */
function receivedTypeName(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (value instanceof Date) return 'date'
  if (typeof value === 'number') return Number.isNaN(value) ? 'nan' : 'number'
  return typeof value
}

/**
 * Tool-argument messages worded as zod 3 worded them, so the
 * `Invalid arguments: <path>: <message>` line clients and agents read (and
 * tests and logs match on) stays stable across zod versions. Covers the
 * issue kinds jsonSchemaPropToZod can produce; anything else falls through to
 * zod's own message.
 */
const toolArgMessage = (issue: { code?: string; input?: unknown; expected?: unknown; values?: unknown[] }): string | undefined => {
  if (issue.code === 'invalid_type') {
    return issue.input === undefined ? 'Required' : `Expected ${String(issue.expected)}, received ${receivedTypeName(issue.input)}`
  }
  if (issue.code === 'invalid_value' && Array.isArray(issue.values)) {
    const quote = (v: unknown) => (typeof v === 'string' ? `'${v}'` : String(v))
    return `Invalid enum value. Expected ${issue.values.map(quote).join(' | ')}, received ${quote(issue.input)}`
  }
  if (issue.code === 'invalid_union') return 'Invalid input'
  return undefined
}

/**
 * Validate raw tool-call arguments against a ToolDefinition's inputSchema.
 * Shared by the top-level CallToolRequestSchema handler (server.ts) and the
 * plur_admin dispatch handler below — one validation path AND one error-
 * formatting path, so tools dispatched through plur_admin get the same
 * array-shape hint and error flag. errorPayload is the full formatted error,
 * including the `_isError` marker server.ts checks generically after ANY tool
 * handler returns.
 */
export function validateToolArgs(
  tool: ToolDefinition,
  rawArgs: Record<string, unknown>,
): { ok: true; data: Record<string, unknown> } | {
  ok: false
  /**
   * Missing field NAMES that are array-typed. Sits OUTSIDE `errorPayload` so
   * the forensic log can separate the array-param drop from a scalar-only miss
   * without adding a field to the client-visible error response.
   */
  missingArrayParams: string[]
  errorPayload: {
    error: string
    success: false
    received_fields: string[]
    missing_fields: string[]
    drop?: 'whole_payload' | 'partial'
    _isError: true
  }
} {
  const schema = tool.inputSchema as any
  if (!schema?.properties) return { ok: true, data: rawArgs }

  const shape: Record<string, z.ZodTypeAny> = {}
  for (const [key, prop] of Object.entries(schema.properties) as [string, any][]) {
    const field = jsonSchemaPropToZod(prop)
    shape[key] = schema.required?.includes(key) ? field : field.optional()
  }
  // reportInput keeps each issue's input, which the missing-field check reads.
  const parsed = z.object(shape).passthrough().safeParse(rawArgs, { error: toolArgMessage, reportInput: true })
  if (!parsed.success) {
    const receivedFields = Object.keys(rawArgs)
    const details = parsed.error.issues.map(i => `${i.path.join('.') || 'root'}: ${i.message}`).join(', ')
    const hasArrayParam = Object.values((schema.properties ?? {}) as Record<string, any>)
      .some((p: any) => p?.type === 'array')

    // Field NAMES the schema expected but that did not arrive at all.
    const missingFields = parsed.error.issues
      .filter((i) => i.code === 'invalid_type' && i.input === undefined)
      .map((i) => String(i.path[0] ?? ''))
      .filter((k: string) => k.length > 0)

    // Two drop shapes. A PARTIAL drop discards trailing fields and correlates with arrays, so it keeps the array hint.
    // A WHOLE-payload drop is not array-specific (it correlates with batched tool_use blocks) and is transient, so
    // the guidance is "retry the identical payload alone in the message", not "reshape your arrays".
    const missingArrayParams = missingFields
      .filter((k: string) => (schema.properties as any)?.[k]?.type === 'array')

    const wholePayloadDrop = receivedFields.length === 0
    // Any partial arrival is recorded, not only one missing an array param.
    //
    // Gating on `missingArrayParams.length > 0` would make every logged partial
    // drop involve an array by construction, so the log could never test the
    // array hypothesis. A scalar-only miss is usually an ordinary caller error
    // rather than a client drop, so the two populations are separated by
    // `missingArrayParams` on the record instead of by excluding one of them.
    const partialDrop = !wholePayloadDrop && missingFields.length > 0
    // What gets RECORDED and what gets EXPLAINED are different questions.
    // The array hint tells a caller to reshape array params, which is wrong
    // advice for a scalar-only miss — that caller simply omitted a field. So
    // the hint stays keyed on an array actually being missing, while the log
    // records both populations.
    const arrayShapedDrop = partialDrop && missingArrayParams.length > 0

    let dropHint = ''
    if (wholePayloadDrop) {
      dropHint = ' Known intermittent client-side issue: some MCP ' +
        'clients transiently drop the ENTIRE arguments payload — most often when several tool calls ' +
        'are batched into a single message. Nothing was stored or evaluated. Retry the IDENTICAL ' +
        'call with the full payload, as the ONLY tool call in that message — identical retries ' +
        'typically succeed. If two identical retries fail the same way, the arguments really are ' +
        'absent from your call — re-issue it with the intended fields.' +
        (hasArrayParam
          ? ' If retries keep failing specifically on array parameters, pass them as a JSON string ' +
            '(e.g. tags: "[\\"a\\",\\"b\\"]") or a comma-separated string (tags: "a, b") — the server ' +
            'coerces both back into arrays. (A list of free-text statements such as engram_suggestions ' +
            'is not comma-split: send it as a JSON string; a bare string is one item.)'
          : '')
    } else if (arrayShapedDrop) {
      dropHint = ' Known client-side bug: some MCP clients drop ' +
        `array-typed parameters from a large arguments payload while keeping the earlier fields ` +
        `(here: ${missingArrayParams.join(', ')}). This is size-sensitive — the same call often ` +
        `succeeds with a shorter payload, so shrink the other fields (e.g. a briefer summary) as well. ` +
        'Retry passing array parameters as a JSON string ' +
        '(e.g. tags: "[\\"a\\",\\"b\\"]") or a comma-separated string (tags: "a, b") — the server coerces ' +
        'both back into arrays. (A list of free-text statements such as engram_suggestions is not ' +
        'comma-split: send it as a JSON string; a bare string is one item.)'
    }

    const receivedNote = receivedFields.length > 0
      ? `Received fields: [${receivedFields.join(', ')}].`
      : 'Received no fields (the arguments object was empty).'
    const disposition = wholePayloadDrop
      ? 'The request reached the server but its arguments did not — do not abandon the call, and do ' +
        'not rewrite the payload: it was never evaluated. Retry the IDENTICAL call; it usually ' +
        'succeeds. If you issued several tool calls in one message, send them one per message — ' +
        'batching is the strongest correlate of this drop.'
      : 'The call reached the server — this is a malformed-arguments error, not a transport failure. ' +
        'Fix the field(s) named above and retry; do not abandon the call.'
    return {
      ok: false,
      missingArrayParams,
      errorPayload: {
        error: `Invalid arguments: ${details}. ${receivedNote} ${disposition}${dropHint}`,
        success: false,
        received_fields: receivedFields,
        missing_fields: missingFields,
        ...(wholePayloadDrop
          ? { drop: 'whole_payload' as const }
          : partialDrop ? { drop: 'partial' as const } : {}),
        _isError: true,
      },
    }
  }
  return { ok: true, data: parsed.data as Record<string, unknown> }
}

const PLUR_GUIDE_EMPTY = `## PLUR — Empty Store

You have **0 engrams**. This session's learnings will be lost unless you store them.

### What to store (call plur_learn):
- When the user corrects you ("no, use X not Y")
- When the user states a preference ("always do X", "never Y")
- When you discover a convention or pattern in the codebase
- Architecture decisions and their rationale

### Session workflow:
1. Work on your task
2. Call **plur_learn** whenever you encounter something worth remembering
3. Call **plur_session_end** before the conversation ends — suggest new engrams

The more you store now, the smarter you start next session.`

/** How many remote scopes the session-start guide names before "+N more". */
export const GUIDE_SCOPE_LIST_MAX = 20

const PLUR_GUIDE = `## PLUR Quick Start

### Session Workflow
1. **plur_session_start** (you just called this) — context loaded
2. Work on your task
3. Call **plur_learn** when the user corrects you or states a preference
4. Call **plur_feedback** to rate which injected engrams helped
5. Call **plur_session_end** before the conversation ends — suggest new engrams

### Core Tools
- **plur_learn** — one assertion per call, small enough to act on at a glance. The
  mechanism goes in \`rationale\`, the evidence in \`source\`. Call it often, and do not
  force one: a bad engram costs injection budget forever, a missed one costs a re-ask.
  For anything beyond a one-line correction, use the \`plur-create-engrams\` skill —
  it is the authoring contract, not a style preference.
- **plur_recall** — search engrams by topic (default: hybrid BM25 + embeddings; use mode:"keyword" for BM25-only)
- **plur_forget** — retire an outdated engram`

// Exported so the server dispatch loop can tick it once per tool call.
/**
 * Composition feedback on a written engram.
 *
 * Not a length warning: naming WHICH field each excess span belongs to is
 * actionable, a bare character count is not. Reported after the write, never
 * blocking it — the same posture as dedup.near_duplicates.
 *
 * The signal that matters most is the last one: a long statement with an EMPTY
 * rationale means the author had a mechanism to state and did not state it.
 */
export function composeHints(statement: string, rationale?: string, source?: string): {
  chars: number
  misplaced: string[]
} | undefined {
  const hints: string[] = []
  const chars = statement.length
  if (chars <= 400) return undefined

  if (/\b(on|proven|observed|stated|decided|confirmed)\s+20\d\d-\d\d-\d\d/i.test(statement)) {
    hints.push('carries a dated observation — that is a citation, move it to `source`')
  }
  const engRefs = statement.match(/\b(ENG|ABS|META)-[A-Za-z0-9-]+/g)
  if (engRefs && engRefs.length >= 2) {
    hints.push(`names ${engRefs.length} other engrams — use relations.supersedes, or cite them in \`rationale\``)
  }
  if (/\b(because|since|the reason is|which is why)\b/i.test(statement) && !rationale) {
    hints.push('argues its own case inline while `rationale` is empty — move the mechanism there')
  }
  if (/\b(and also|additionally|separately|furthermore)\b/i.test(statement)) {
    hints.push('contains "and also" — that is a second engram, split it')
  }
  if (!rationale) {
    hints.push('`rationale` is empty on a long statement: state the mechanism that makes this true, and therefore when it stops being true')
  }
  if (!source) {
    hints.push('`source` is empty: where did this come from')
  }
  if (!hints.length) return undefined
  return { chars, misplaced: hints }
}

export const mcpCanary = new CapabilityCanary({ threshold: 10 })
mcpCanary.expect({
  id: 'session_start_hook',
  description: 'Automatic memory injection via hooks',
  fix: 'Run: npx @plur-ai/plur init',
})
mcpCanary.expect({
  id: 'learn_activity',
  description: 'Learning from corrections',
  fix: 'Call plur_learn when corrected. If using hooks, verify they are installed.',
})

/**
 * Session injection telemetry: session_id → { pack_name → engram count, __total_injections → inject calls },
 * surfaced at plur_session_end. Process-scoped; entries are removed at session_end, and a TTL guard caps memory if
 * session_end never runs.
 */
interface SessionTelemetry {
  pack_counts: Record<string, number>
  /** Number of distinct inject calls (plur_session_start + plur_inject/hybrid). */
  injection_calls: number
  /** ISO timestamp of session_start — used for TTL cleanup. */
  started_at: string
  /**
   * Session-start default write scope — what `plur_session_scope`
   * op:"clear" reverts to. Kept in this session-keyed state rather than in a
   * process-global.
   */
  default_scope?: string | null
  /** How the session-start default was derived. */
  default_scope_source?: 'caller' | 'folder-map' | 'project-config' | 'none'
  /** True while a mid-session plur_session_scope op:"set" is in effect. */
  scope_adjusted?: boolean
  /**
   * The workspace (its roots) the session started in, and the resolver's
   * answer for it then: the start default holds only while both are unchanged.
   */
  workspace_key?: string
  workspace_scope?: string | null
}
const _sessionTelemetry = new Map<string, SessionTelemetry>()

/** TTL for unclosed sessions: 8 hours. Prevents unbounded memory if session_end is never called. */
const SESSION_TTL_MS = 8 * 60 * 60 * 1000

/** How a session-end upload reports its notary: a claim checked against the expected address only. */
function notaryFields(rec: { signer?: string; timestamp?: string; signature_pending?: boolean }, gatewayUrl: string | undefined): Record<string, unknown> {
  if (!rec.signer) {
    return rec.signature_pending
      ? { notary_pending: 'the stored document could not be read back to show its notary signature; plur verify --manifest <ref> checks whether it was signed' }
      : {}
  }
  const claim = notaryClaim(gatewayUrl, rec.signer)
  if (claim.expected === true) return { notary: rec.signer, notarised_at: rec.timestamp }
  return {
    notary_claimed: rec.signer,
    notary_check: claim.expected === false
      ? 'NOT the expected notary for this gateway — do not treat this upload as notarised'
      : 'no notary is known for this gateway; check with plur verify --manifest <ref> --notary <address>',
  }
}

/**
 * Expired sessions whose telemetry an id-only sweep already dropped, but whose
 * keyed scope registration it could not clear (no Plur in hand). The next
 * plur-bearing sweep clears them; without this list that sweep, which iterates
 * `_sessionTelemetry`, would never see the id and the registration would leak
 * for the life of the process.
 */
const _pendingScopeEvictions = new Set<string>()

function _cleanExpiredSessions(plur?: Plur): void {
  const cutoff = Date.now() - SESSION_TTL_MS
  for (const [id, state] of _sessionTelemetry) {
    if (new Date(state.started_at).getTime() < cutoff) {
      _sessionTelemetry.delete(id)
      _pendingScopeEvictions.add(id)
    }
  }
  // Evict expired sessions' keyed scope registrations alongside their
  // telemetry — including ones an earlier id-only sweep expired.
  if (plur) {
    for (const id of _pendingScopeEvictions) {
      try { plur.clearSessionScope({ session: id }) } catch { /* best-effort */ }
    }
    _pendingScopeEvictions.clear()
  }
}

/**
 * The session an untagged `plur_inject` / `plur_inject_hybrid` call belongs to.
 *
 * Derived, not stored: one process may serve concurrent sessions, so a single
 * module-level "active session" would be reassigned by overlapping
 * session_start calls and misattribute injects. Answered only when it is
 * UNAMBIGUOUS: with exactly one session open the implicit attribution is
 * correct. With none or several there is no right answer, and recording
 * nothing beats recording against the wrong session. Callers that need
 * attribution under concurrency pass `session_id` explicitly.
 */
function _implicitSessionId(): string | undefined {
  _cleanExpiredSessions()
  if (_sessionTelemetry.size !== 1) return undefined
  return _sessionTelemetry.keys().next().value
}

/**
 * Drop all session telemetry.
 *
 * The map is module-level, so it outlives any single `Plur` instance and leaks
 * between tests in one file. Exported as a test seam — and usable by an
 * embedding consumer that recycles the tool definitions across tenants — so
 * "which sessions are open" is a controllable input.
 */
export function _resetSessionTelemetry(): void {
  _sessionTelemetry.clear()
  _pendingScopeEvictions.clear()
}

/**
 * The dedup decision a single-write entry point reports. `learn()` /
 * `learnRouted()` return the EXISTING engram, with `write_count` incremented,
 * when the write was absorbed as a duplicate; a fresh engram has write_count 1
 * (or none). Mirrors plur_learn_batch's `NOOP` + `existing_id`.
 */
function learnDecision(engram: { id: string; write_count?: number }, plur?: { reinforcementOf?(e: object): { existing_id: string; existing_statement: string; swallowed: string } | null }):
  | { decision: 'ADD' }
  | { decision: 'NOOP'; existing_id: string }
  | { decision: 'REINFORCE'; existing_id: string; reinforced: { existing_statement: string; swallowed: string } } {
  // An exact normalised restatement that reinforced the engram
  // it matched. The reply carries both texts so the caller sees what was
  // swallowed and what it was folded into.
  const r = plur?.reinforcementOf?.(engram)
  if (r) return { decision: 'REINFORCE', existing_id: r.existing_id, reinforced: { existing_statement: r.existing_statement, swallowed: r.swallowed } }
  return (engram.write_count ?? 1) > 1 ? { decision: 'NOOP', existing_id: engram.id } : { decision: 'ADD' }
}

/**
 * Write-time reinforcement default for MCP writes. The ONE
 * place the MCP default lives: plur_learn and plur_learn_batch pass it as
 * `reinforce_exact_default`, which applies only when config.yaml has no
 * `learn.reinforce_exact`. Core's own default stays off. The release default
 * is an owner decision; change it here.
 */
export const MCP_REINFORCE_EXACT_DEFAULT = true

/**
 * What an agent's pin turned into. MCP tools write as `agent`;
 * with `pinning.agents: request` the engram is stored unpinned and carries a
 * pin request, and the reply must say so — an agent told nothing would report
 * a pin that does not exist, or retry it.
 */
const PIN_REQUEST_NOTE =
  'Stored UNPINNED: on this install pinning is reserved for the owner (pinning.agents: request). '
  + 'A pin request was recorded; the owner reviews it with `plur pin review`. Do not retry the pin, '
  + 'and tell the user it is waiting for their approval.'
function pinRequestReply(engram: unknown): Record<string, unknown> {
  const request = pinRequestOf(engram as never)
  return request ? { pinned: false, pin_request: request, pin_note: PIN_REQUEST_NOTE } : {}
}
function pinDeniedReply(err: PinDeniedError): Record<string, unknown> {
  return { success: false, error: 'pin_denied', note: err.message }
}

/**
 * The `.plur.yaml` scope/domain this server may adopt: only from a directory trusted with `plur trust <dir>`, else a
 * cloned repo could redirect personal notes into a team scope. Trust is checked on the file's own directory from the
 * same read, and fails closed. An ignored file yields `warning` (surfaced at session_start, stderr once per file).
 */
const _warnedUntrustedConfigs = new Set<string>()

/**
 * What a not-yet-stored pinned engram will cost in the pinned set, in tokens —
 * for plur_learn_batch's per-item quota walk. The engram does not exist yet,
 * so this renders the fields it will carry the way core's `estimateTokens`
 * does (layer 3, with its field-sum floor) under a placeholder id of a real
 * id's width. An estimate: enough to stop a batch from claiming the same free
 * room five times, not an exact pre-check.
 */
function _estimatePinnedCost(
  statement: string,
  ctx: { domain?: string; rationale?: string; commitment?: unknown },
): number {
  const id = 'ENG-0000-0000-000'
  const text = String(statement ?? '')
  const commitment = typeof ctx.commitment === 'string' ? ctx.commitment : undefined
  let rendered = 0
  try {
    rendered = formatLayer3({ id, statement: text, domain: ctx.domain, rationale: ctx.rationale, commitment, confidence_score: 0 } as never).length + 1
  } catch { /* fall back to the field sum */ }
  const fieldSum = id.length + 4 + text.length +
    (ctx.rationale ? 15 + ctx.rationale.length : 0) +
    (ctx.domain ? ctx.domain.length + 10 : 0) + (commitment ? commitment.length + 14 : 0) + 23
  return Math.ceil(Math.max(rendered, fieldSum) / 4)
}

/**
 * The trust command the warning names: core's, built with core's one shell
 * module. The server checks `<its store root>/trust.yaml`, so a store that is
 * not the default one is named with `--path`. Re-exported for this package's
 * callers and tests.
 */
export { trustCommand }

/** plur_status's `folder_map` field: present only when the map is broken. */
function folderMapStatus(root: string): { folder_map?: Record<string, unknown> } {
  let p: FolderMapProblem | null
  try { p = folderMapProblem(root) } catch { return {} }
  if (!p) return {}
  const advice = folderMapAdvice(p, root)
  return {
    folder_map: {
      ok: false,
      file: p.file,
      problem: p.problem,
      ...(p.line !== undefined ? { line: p.line } : {}),
      ...(p.column !== undefined ? { column: p.column } : {}),
      fixable: p.fixable,
      ...(advice.command ? { repair_command: advice.command } : {}),
      ...(advice.summary ? { repair_summary: advice.summary } : {}),
      advice: `Memory tools are paused until it is fixed. ${advice.text}`,
    },
  }
}

/**
 * The command that turns PLUR back on for a folder-map entry, for the answer
 * the memory tools give in an `off` folder (folder-gate.ts). Same store rule
 * as {@link trustCommand}: a non-default store is named with `--path`, or the
 * change lands in a map this server never reads. Null when the entry cannot
 * be quoted safely.
 */
export function folderOnCommand(entry: string, storageRoot?: string, platform: NodeJS.Platform = process.platform): string | null {
  return plurCommand(['folders', 'set', entry, '--on'], { platform, ...(storageRoot ? { store: storageRoot } : {}) })
}

/**
 * A store error without the file's contents. A YAML parse error carries a
 * code frame — the lines around the fault, which are engram statements — and
 * plur_status is an admin tool that answers in a folder where PLUR is off.
 * Keep the first line (what went wrong, and the line and column).
 */
export function redactStoreErrors(errors: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(errors).map(([k, v]) => [k, String(v).split('\n', 1)[0].slice(0, 300)]))
}

/** The scope grammar is core's (shell.ts). The domain one matches the folder question's (core folder-ask.ts): bounded, no spaces or controls. */
const UNTRUSTED_SCOPE_GRAMMAR = SCOPE_GRAMMAR
const UNTRUSTED_DOMAIN_GRAMMAR = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/
/** Untrusted text as quoted data: core's escapedText, cut at 1024 characters. */
function _escapedText(s: string): string {
  return escapedText(s, { max: 1024 })
}

/**
 * The workspace's default write scope, attached by the server to a call's
 * arguments as a FolderScopeContext. Every path that picks a default for an
 * unscoped write reads it, and asks it at the moment the write is admitted,
 * so the roots are the current ones. A Symbol key, so a client cannot set it:
 * JSON arguments carry only string keys.
 */
export const FOLDER_SCOPE: unique symbol = Symbol('plur.folderScope')

/**
 * What the server attaches under FOLDER_SCOPE. `resolve()` fetches the
 * workspace now and runs the one resolver (folder-gate.ts
 * workspaceWriteScope): the scope every root agrees on, or null — and null is
 * final, nothing falls back after it. `key` identifies the workspace (its
 * roots), so a session default from plur_session_start is dropped when the
 * roots change. null from resolve(): the workspace could not be read, which
 * also means no scope.
 */
export interface FolderScopeContext {
  /** Set where memory is off or undecided: the tool writes nothing and contacts nobody, but see plur_doctor. */
  memoryOff?: { why: string; decided: boolean }
  resolve(): Promise<{ scope: string | null; key: string; roots?: Array<{ root: string; scope: string | null }> } | null>
  /** Cached status for the policy admitted by the gate, never process cwd. */
  serverStatus?(explicitScope?: string): Promise<string[]>
  /**
   * The same answer for the workspace the folder gate admitted this call in,
   * with no new roots request. Reads use it; writes use resolve(), which
   * re-reads the roots at the moment the write is admitted. Absent when the
   * call was not gated: reads then use resolve().
   */
  admitted?(): { scope: string | null; key: string; roots?: Array<{ root: string; scope: string | null }> } | null
}

const BLANK_SCOPE = 'scope must be a non-empty string. Leave it out to save to the default. Nothing was saved.'

class RootsDisagreeError extends Error {
  readonly refusal: { saved: false; refused: 'roots-disagree'; choices: string[]; message: string }
  constructor(roots: Array<{ root: string; scope: string | null }>) {
    const choices = [...new Set([...roots.flatMap(r => r.scope ? [r.scope] : []), ...(roots.some(r => !r.scope) ? ['global'] : [])])]
    const message = `This window has folders that save to different places: ${roots.map(r => `${JSON.stringify(r.root)} → ${r.scope ? JSON.stringify(r.scope) : 'this laptop only'}`).join('; ')}. Pass scope to choose: ${choices.map(c => JSON.stringify(c) + (c === 'global' ? ' (this laptop only)' : '')).join(' or ')}. Nothing was saved.`
    super(message)
    this.refusal = { saved: false, refused: 'roots-disagree', choices, message }
  }
}

async function _readContextScopes(args: Record<string, unknown>): Promise<string[] | undefined> {
  if (args.scope !== undefined) return undefined
  const ctx = _folderContext(args)
  try {
    const ws = ctx?.admitted ? ctx.admitted() : await ctx?.resolve()
    return ws?.roots ? [...new Set(ws.roots.flatMap(r => r.scope ? [r.scope] : []))] : undefined
  } catch { return undefined }
}

function _folderContext(args: Record<string, unknown>): FolderScopeContext | null {
  const c = (args as Record<PropertyKey, unknown>)[FOLDER_SCOPE] as FolderScopeContext | undefined
  return c && typeof c === 'object' && typeof c.resolve === 'function' ? c : null
}

const _memoryOff = (args: Record<string, unknown>): string | undefined => _folderContext(args)?.memoryOff?.why

export function readTrustedProjectConfig(
  trust: { isDirectoryTrusted(dir: string): boolean; readonly storageRoot?: string },
): { scope?: string; domain?: string; warning?: string } {
  const configPath = findProjectConfigPath()
  const raw = readProjectConfigFromPath(configPath)
  if (!raw.scope && !raw.domain) return {}
  const configDir = configPath ? dirname(configPath) : null
  let trusted = false
  try {
    trusted = configDir !== null && trust.isDirectoryTrusted(configDir)
  } catch {
    trusted = false
  }
  if (trusted) return { scope: raw.scope, domain: raw.domain }
  // The file is untrusted, so its values and its path are data from the
  // repository: grammar-checked, quoted and escaped, never copied as free
  // text into the model's context.
  const declared = [
    raw.scope ? (UNTRUSTED_SCOPE_GRAMMAR.test(raw.scope) ? `scope ${_escapedText(raw.scope)}` : 'an invalid scope') : null,
    raw.domain ? (UNTRUSTED_DOMAIN_GRAMMAR.test(raw.domain) ? `domain ${_escapedText(raw.domain)}` : 'an invalid domain') : null,
  ].filter(Boolean).join(' / ')
  const cmd = trustCommand(configDir, trust.storageRoot)
  const warning =
    `${configPath ? _escapedText(configPath) : '.plur.yaml'} declares ${declared}, but ` +
    `${configDir ? _escapedText(configDir) : 'its directory'} is not a trusted ` +
    `directory — ignoring it and using the local default scope instead. If this project is yours, ` +
    (cmd !== null ? `run: ${cmd}` : 'run `plur trust` for that directory from a terminal.')
  if (configPath && !_warnedUntrustedConfigs.has(configPath)) {
    _warnedUntrustedConfigs.add(configPath)
    try { process.stderr.write(`[plur] ${warning}\n`) } catch { /* never fail a tool over a log line */ }
  }
  return { warning }
}

/**
 * Why an auto-route candidate was refused, in words. Core refuses two kinds
 * alike (`refusedShared`): a SHARED scope, and a PERSONAL scope backed by a
 * remote store that is not verifiably the user's own `/me` namespace. The two
 * are worded differently so the caller knows what the scope is and what
 * passing it explicitly would do.
 */
function describeRefusedRoute(scope: string): { kind: 'shared' | 'remote-personal'; what: string; rule: string } {
  return isSharedScope(scope)
    ? { kind: 'shared', what: `the shared scope "${scope}"`, rule: 'unscoped writes are never auto-routed into a shared store' }
    : {
        kind: 'remote-personal',
        what: `"${scope}", a personal scope on a remote store that is not verified as your own namespace (its /me identity is unknown or belongs to another user)`,
        rule: 'unscoped writes are never auto-routed into a remote personal namespace that is not verifiably yours',
      }
}

/** Resolve the session for an injection: explicit argument first, then implicit. */
function _resolveInjectionSession(args: Record<string, unknown>): string | undefined {
  const explicit = args.session_id
  if (typeof explicit === 'string' && explicit.length > 0) return explicit
  return _implicitSessionId()
}

/** plur_session_scope's note when no session is open. */
const NO_SESSION_SLOT_WARNING =
  'No session is open, so this is the process-default slot. An id-less plur_learn / plur_inject / plur_recall uses ' +
  'NO session default unless exactly one session is open, so this slot governs neither writes nor the recall ' +
  'dialing context. Call plur_session_start (then plur_session_scope with its session_id) to scope a session.'

/**
 * The session an INJECT passes to core: explicit `session_id`, else the lone open session, else core's
 * `NO_SESSION` — never `undefined`, which would fall back to the last-started session's default (possibly a team
 * scope) and leak an id-less inject into another session's scope. Expired sessions are swept first, so an id past
 * its TTL is no session. Without a FolderScopeContext an id this process never registered is no session, the rule
 * `_writeSession` applies to writes.
 */
function _resolveWriteSession(args: Record<string, unknown>, plur: Plur): string {
  _cleanExpiredSessions(plur)
  const chosen = _resolveInjectionSession(args)
  if (chosen === undefined) return NO_SESSION
  if (!_folderContext(args) && !_knownSession(chosen, plur, false)) return NO_SESSION
  return chosen
}

/** Registry keys holding a workspace's scope; no real session id starts with NUL. */
const FOLDER_SCOPE_SESSION_PREFIX = '\u0000plur:folder-scope:'

/**
 * True when `id` names a session this process knows. Through the server
 * (`viaServer`) only a session started here counts: a scope registered under
 * an arbitrary id, or an id shaped like the resolver's own registry keys, is
 * no session. Outside the server, a session registered in core counts too.
 */
function _knownSession(id: string, plur: Plur, viaServer: boolean): boolean {
  if (id.startsWith('\u0000')) return false
  if (_sessionTelemetry.has(id)) return true
  if (viaServer) return false
  try { return plur.trackedSessionScopes().includes(id) } catch { return false }
}

/**
 * The session a WRITE passes to core; every default for an unscoped write comes through here.
 * - A scope set by plur_session_scope op:"set" is kept.
 * - A plur_session_start default holds only while the workspace roots are unchanged; otherwise this write uses the
 *   workspace's answer (the default itself is not changed).
 * - No session (none, several unnamed, or unknown id — never the process slot): the scope every root agrees on, or
 *   none. Roots are resolved right before core admits the write. An explicit `scope` still wins in core; without a
 *   FolderScopeContext the session alone decides, and an id core has no registration for is no session.
 */
async function _writeSession(args: Record<string, unknown>, plur: Plur, base?: string | undefined, read = false, explicitDestinations = false): Promise<string> {
  if (!read && typeof args.scope === 'string' && args.scope.trim() === '') throw new Error(BLANK_SCOPE)
  // An explicit id past its TTL resolves to nothing: expire it, and clear its
  // registration, before resolving.
  _cleanExpiredSessions(plur)
  const explicit = typeof args.session_id === 'string' && args.session_id.length > 0 ? args.session_id : undefined
  const chosen = base !== undefined ? base : (explicit ?? _implicitSessionId())
  const ctx = _folderContext(args)
  // Without the server, an id core holds no registration for is no session:
  // core would answer it with the process slot the last-started session set.
  if (!ctx) return chosen !== undefined && _knownSession(chosen, plur, false) ? chosen : NO_SESSION
  // An id this process never registered has no default.
  const session = chosen !== undefined && _knownSession(chosen, plur, true) ? chosen : NO_SESSION
  let ws: Awaited<ReturnType<FolderScopeContext['resolve']>> = null
  try { ws = read && ctx.admitted ? ctx.admitted() : await ctx.resolve() } catch { ws = null }
  const record = session !== NO_SESSION ? _sessionTelemetry.get(session) : undefined
  // A default the caller chose for this session is a destination too, while it holds.
  const chose = record !== undefined && (record.scope_adjusted === true
    || (record.default_scope_source === 'caller' && ws !== null && record.workspace_key === ws.key && record.workspace_scope === ws.scope))
  if (!read && args.scope === undefined && !explicitDestinations && !chose && ws?.roots) throw new RootsDisagreeError(ws.roots)
  if (session !== NO_SESSION) {
    const own = plur.getSessionScope({ session })
    if (record?.scope_adjusted) return session
    // A start default holds while the workspace is the one the session
    // started in: the same roots AND the same answer from the resolver, so an
    // edit of the folder map or a .plur.yaml drops it too.
    if (record && own != null && ws !== null && record.workspace_key === ws.key && record.workspace_scope === ws.scope) return session
  }
  const scope = ws?.scope ?? null
  if (scope === null) return NO_SESSION
  const key = FOLDER_SCOPE_SESSION_PREFIX + scope
  plur.setSessionScope(scope, { session: key })
  return key
}

/**
 * The session whose default scope sets the remote dialing context of an
 * unscoped READ (the read-side twin of `_writeSession`). The same rule: a
 * session's own default while it holds, else the workspace's scope from the
 * one resolver (workspaceWriteScope) — only when every workspace input agrees
 * on one scope — else no scope. So an unscoped recall in a team folder dials
 * that team's store exactly as a session started there would, with or without
 * plur_session_start. An explicit `scope` on the call still wins in core. The
 * workspace is the one the folder gate admitted the call in
 * (FolderScopeContext.admitted).
 */
function _readSession(args: Record<string, unknown>, plur: Plur): Promise<string> {
  // The workspace the gate admitted the call in, not a fresh roots request:
  // a read is answered in the workspace it was admitted in.
  return _writeSession(args, plur, undefined, true)
}

/**
 * Resolve the session a `plur_session_scope` operation targets.
 *
 * Same derivation contract as `_implicitSessionId`: explicit `session_id`
 * always wins; with exactly one session open the implicit answer is
 * unambiguous; with none the process-default slot is the target (the
 * pre-session_start / hookless deployment). With SEVERAL open and no
 * explicit id there is no right answer — `ambiguous` is surfaced so writes
 * (set/clear) can refuse instead of silently landing in the process slot,
 * where one session's scope change would decide another session's writes.
 */
function _resolveScopeSession(args: Record<string, unknown>): { session?: string; ambiguous: boolean; open: number } {
  const explicit = args.session_id
  if (typeof explicit === 'string' && explicit.length > 0) {
    return { session: explicit, ambiguous: false, open: _sessionTelemetry.size }
  }
  _cleanExpiredSessions()
  const open = _sessionTelemetry.size
  if (open === 1) return { session: _sessionTelemetry.keys().next().value, ambiguous: false, open }
  return { session: undefined, ambiguous: open > 1, open }
}

/** Record pack counts from an InjectionResult into the active session's telemetry. */
function _recordInjectionTelemetry(session_id: string | undefined, injected_packs: Record<string, number> | undefined): void {
  if (!session_id) return
  const state = _sessionTelemetry.get(session_id)
  if (!state) return

  // The CALL is counted whether or not it injected anything. Core only builds
  // `injected_packs` when at least one engram was injected, so returning early
  // on its absence would undercount exactly when retrieval does badly (no
  // match, or a BM25 fallback while the embedder loads), biasing the metric
  // toward sessions that went well.
  state.injection_calls++

  if (!injected_packs) return
  for (const [pack, count] of Object.entries(injected_packs)) {
    state.pack_counts[pack] = (state.pack_counts[pack] ?? 0) + count
  }
}

const INJECT_HYBRID_DEPRECATION =
  'plur_inject_hybrid is deprecated since 0.24.1 — use plur_inject with mode: "hybrid". This alias will be removed in 0.26.'

/**
 * The canonical `plur_inject` handler (#1894). Hoisted so the deprecated
 * `plur_inject_hybrid` alias forwards to it with `mode: 'hybrid'` instead of
 * keeping a second copy of the hybrid branch.
 */
const injectHandler: ToolDefinition['handler'] = async (args, plur) => {
  if (args.mode === 'hybrid') {
    // One deadline from handler entry, as plur_recall.
    const deadline_at = Date.now() + resolveRecallDeadlineMs()
    // An ambiguous/absent session passes NO_SESSION (no session default).
    const session_id = _resolveWriteSession(args, plur)
    const result = await plur.injectHybrid(args.task as string, {
      // #2001: config.yaml `injection_budget` unless the caller gives one.
      budget: (args.budget as number | undefined) ?? plur.injectionBudget(),
      scope: args.scope as string | undefined,
      source: 'inject',
      trigger: 'tool', // #1973
      session_id,
      deadline_at,
      ...hintsOf(args),
      // The dialing context follows the same rule as writes — the
      // workspace's scope when the session has no default of its own.
      // session_id above stays the caller's for attribution.
      dial_session: await _readSession(args, plur),
    })
    _recordInjectionTelemetry(session_id, result.injected_packs)
    const response: Record<string, unknown> = {
      // See plur_inject — every section injected_ids covers is in the reply.
      constraints: result.constraints,
      directives: result.directives,
      consider: result.consider,
      count: result.count,
      tokens_used: result.tokens_used,
      injected_ids: result.injected_ids,
      ...extensionFields(result),
      // A degraded injection says so; otherwise the mode is 'hybrid'.
      mode: result.mode === 'hybrid-degraded' ? 'hybrid-degraded' : 'hybrid',
      ...(result.degraded_reason ? { degraded_reason: result.degraded_reason } : {}),
      ...((result.mode === 'hybrid-degraded' || result.degraded_reason) && result.embedder_error ? { embedder_error: result.embedder_error } : {}),
      // Unresolved-tension warnings — flag contradicted context
      ...(result.warnings ? { warnings: result.warnings } : {}),
      // Pinned engrams that did not fit. `pinned: true` reads as a
      // promise; it is priority-subject-to-capacity, and a caller must be
      // able to see what it did not get.
      ...(result.omitted_pinned?.length ? { omitted_pinned: result.omitted_pinned } : {}),
    }
    // Per-host remote degradation — only when non-ok.
    attachRemoteStoreDegradation(response, plur)
    // What the server leg did on THIS call.
    attachRecallReport(response, result)
    return response
  }
  // An ambiguous/absent session passes NO_SESSION (no session default).
  const session_id = _resolveWriteSession(args, plur)
  const result = await plur.inject(args.task as string, {
    budget: (args.budget as number | undefined) ?? plur.injectionBudget(),
    scope: args.scope as string | undefined,
    source: 'inject',
    trigger: 'tool', // #1973
    session_id,
    ...hintsOf(args),
  })
  _recordInjectionTelemetry(session_id, result.injected_packs)
  return {
    // The constraints section is part of what injected_ids lists (and
    // what the store records as injected), so it must be in the reply.
    // First, as in plur_session_start: prohibitions are read first.
    constraints: result.constraints,
    directives: result.directives,
    consider: result.consider,
    count: result.count,
    tokens_used: result.tokens_used,
    injected_ids: result.injected_ids,
    ...extensionFields(result),
    // Unresolved-tension warnings — flag contradicted context
    ...(result.warnings ? { warnings: result.warnings } : {}),
    // Pinned engrams that did not fit. `pinned: true` reads as a
    // promise; it is priority-subject-to-capacity, and a caller must be
    // able to see what it did not get.
    ...(result.omitted_pinned?.length ? { omitted_pinned: result.omitted_pinned } : {}),
  }
}

export type ToolProfile = 'full' | 'lean' | 'cursor'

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

// Cursor caps a workspace at ~40 MCP tools, so its profile exposes the day-to-day tools plus every
// `destructiveHint: true` tool; everything else goes through plur_admin (14 core tools + plur_admin = 15).
// Destructive tools are kept OUT of plur_admin's dispatch (enforced in the handler): its single static annotation
// cannot signal per-action risk to clients that gate confirmations on annotations. Every tool that retires,
// deletes or overwrites memory is destructive (forget, packs_uninstall, tensions_purge, tensions resolve,
// validate_meta, report_failure); plur_rescope (leaves a copy) and plur_learn_batch (never overwrites) are not.
// Exported so server.ts's plur://guide builds from this set instead of a second copy.
export const CURSOR_CORE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'plur_session_start',
  'plur_session_end',
  'plur_learn',
  'plur_recall',
  'plur_feedback',
  'plur_forget',
  'plur_status',
  'plur_receipt',
  'plur_doctor',
  'plur_packs_uninstall',
  'plur_tensions_purge',
  'plur_tensions',
  'plur_validate_meta',
  'plur_report_failure',
])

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

function buildAdminDispatchTool(all: ToolDefinition[]): ToolDefinition {
  const byName = new Map(all.map(t => [t.name, t] as const))
  const adminActions = all.map(t => t.name).filter(n => !CURSOR_CORE_TOOL_NAMES.has(n)).sort()
  // The example an agent copies must be a real, currently-dispatchable, current
  // (not deprecated) action — prefer plur_packs_list, fall back to whatever exists.
  const exampleAction = adminActions.includes('plur_packs_list') ? 'plur_packs_list' : adminActions[0]
  const exampleArgs = '{}'

  return {
    name: 'plur_admin',
    description:
      `Gateway to the ${adminActions.length} PLUR operations that are not top-level tools under the ` +
      "current profile (collapsed into one dispatch tool so Cursor's ~40-tool-per-workspace limit is " +
      'not exhausted by PLUR alone). A plur_* name missing from tools/list means it moved HERE — not ' +
      'that the MCP is unavailable. Calling convention: { action: "<tool name>", args: { ...that ' +
      "tool's normal arguments } } — same arguments, same validation, same result as a direct call. " +
      `Example: { action: "${exampleAction}", args: ${exampleArgs} }. Send { action: "help" } for ` +
      `every action's one-line description and argument schema. ${describeActionInventory(adminActions)}`,
    annotations: { title: 'Admin dispatch', readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        // No `enum` here — an invalid action must reach the handler's custom
        // Unknown-action message with the full valid-actions list, not fail
        // at top-level schema validation with a generic "Invalid arguments"
        // error. If `enum: adminActions` were set, the top-level
        // CallToolRequestSchema handler's Zod validation would reject
        // unknown actions before this handler's `if (!target)` branch ever
        // ran.
        action: { type: 'string', description: 'Which underlying plur_* tool to invoke, or "help" to list every action with its description and argument schema' },
        args: { type: 'object', description: "Arguments for the chosen action, matching that tool's normal input schema", additionalProperties: true },
      },
      required: ['action'],
    },
    handler: async (args, plur) => {
      const action = args.action as string
      // The runtime discovery surface. The tool description carries the
      // action NAMES; this returns what each one does and what it takes, so an
      // agent that only knows "plur_admin exists" can learn the whole surface
      // in one call instead of guessing names against the Unknown-action error.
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
      const target = byName.get(action)
      if (!target) {
        const removed = removedToolAnswer(action)
        if (removed) return { ...removed, _isError: true }
        return { error: `Unknown action "${action}". Valid actions: help, ${adminActions.join(', ')}`, success: false, _isError: true }
      }
      // Enforce the annotation-visibility guarantee documented on
      // CURSOR_CORE_TOOL_NAMES. Destructive tools must never execute through
      // this generic dispatch — plur_admin's single static annotation carries
      // no per-action risk signal, so a client gating confirmation prompts on
      // `destructiveHint` would silently lose that gate for a wrapped call.
      // Every destructive tool is in CURSOR_CORE_TOOL_NAMES (directly
      // callable in every profile, with its real annotations), so refusing
      // dispatch loses nothing. Keyed off destructiveHint, not a name list,
      // so future destructive tools are protected automatically.
      if (target.annotations?.destructiveHint === true) {
        return {
          error: `"${action}" is a destructive operation and cannot be dispatched via plur_admin — call the ${action} tool directly (it is exposed in every profile) so your client sees its destructiveHint annotation.`,
          success: false,
          _isError: true,
        }
      }
      const innerArgs = (args.args as Record<string, unknown>) ?? {}
      const validated = validateToolArgs(target, innerArgs)
      if (!validated.ok) {
        // Reuse the exact same formatted error server.ts would produce for a
        // direct call to `target` — prefix with the action name so it's clear
        // which dispatched tool rejected the args, but keep the array hint,
        // received_fields, and _isError marker intact (see validateToolArgs).
        const inner = String(validated.errorPayload.error)
        return { ...validated.errorPayload, error: inner.startsWith(`${action}:`) ? inner : `${action}: ${inner}` }
      }
      try {
        // The folder gate's scope rides on the outer args under a Symbol key,
        // which the inner validation does not copy.
        const carried = (args as Record<PropertyKey, unknown>)[FOLDER_SCOPE]
        const data = carried !== undefined ? { ...validated.data, [FOLDER_SCOPE]: carried } : validated.data
        return await target.handler(data, plur)
      } catch (err: unknown) {
        // An uncaught throw from the wrapped handler propagates up to
        // server.ts's top-level catch, which logs `Tool ${request.params.name}
        // failed: ...` — and request.params.name is always "plur_admin", so
        // prefixing the action name here is what lets that log say which
        // wrapped operation broke. Only once: some handlers' own messages
        // already name the tool.
        const message = (err as Error)?.message ?? String(err)
        throw new Error(message.startsWith(`${action}:`) ? message : `${action}: ${message}`)
      }
    },
  }
}

/** Profile from the environment. The default when nobody says otherwise. */
export function resolveToolProfile(env: NodeJS.ProcessEnv = process.env): ToolProfile {
  const v = env.PLUR_TOOL_PROFILE
  return v === 'full' ? 'full' : v === 'cursor' ? 'cursor' : 'lean'
}

/**
 * The profile the running server was ACTUALLY built with.
 *
 * `createServer` takes an explicit `profile` option, so the environment is not
 * the authority — `createServer(plur, { profile: 'full' })` with no env var set
 * exposes the full surface while `resolveToolProfile()` still says `lean`.
 * Reporting the env-derived value would make plur_doctor describe the wrong
 * surface, in the one field the client has no way to check. Left unset it
 * falls back to the environment, which is right for anything that has not
 * gone through `createServer`.
 */
let activeProfile: ToolProfile | null = null

/** Record the profile a server was constructed with. Called by `createServer`. */
export function setActiveToolProfile(profile: ToolProfile): void {
  activeProfile = profile
}

/** Test seam — forget the recorded profile. */
export function _resetActiveToolProfile(): void {
  activeProfile = null
}

/** The profile in force: what the server was built with, else the environment. */
export function activeToolProfile(): ToolProfile {
  return activeProfile ?? resolveToolProfile()
}

/**
 * The tool surface as the client actually sees it, for a given profile.
 *
 * A consolidated surface is invisible to a client that only reads
 * `tools/list`. Under the lean profile most `plur_*` tools are actions on
 * `plur_admin`, so an agent remembering a standalone name looks it up, misses,
 * and may conclude the MCP is down without ever calling the missing name (so
 * the helpful "call it via plur_admin" error never fires). `plur_doctor`
 * answers "is the engine healthy"; this answers "what is callable" — a
 * different question that must also be answerable in-band.
 */
export function describeToolSurface(profile: ToolProfile = activeToolProfile()): {
  profile: ToolProfile
  standalone: string[]
  admin_actions: string[]
  note: string
} {
  const all = getAllToolDefinitions()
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

export function getToolDefinitions(profile: ToolProfile = 'lean'): ToolDefinition[] {
  const all = getAllToolDefinitions()
  if (profile === 'full') return all
  // 'lean' and 'cursor' are identical: 14 core tools + plur_admin dispatch (15 exposed)
  const core = all.filter(t => CURSOR_CORE_TOOL_NAMES.has(t.name))
  return [...core, buildAdminDispatchTool(all)]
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

/**
 * remote-only folder: refuse a tool that reads or writes a file of this
 * machine's store directly, past the bound Plur instance.
 */
function refuseLocalFileInRemoteOnly(plur: Plur, what: string): void {
  const ro = plur.remoteOnlyFolder()
  if (!ro) return
  throw new RemoteOnlyWriteError(ro.folder, ro.scope, undefined, ro.blocked ? 'blocked' : 'local-store', ro.blocked ?? what)
}

/**
 * remote-only folder: refuse a tool that would send memories to a model the
 * caller names. That model is not the folder's team server, so nothing is
 * sent; the refusal comes before any memory is read.
 */
function refuseModelInRemoteOnly(plur: Plur, tool: string): void {
  if (!plur.remoteOnlyFolder()) return
  throw new Error(`This folder is remote-only: its memory goes only to its team server, and ${tool} would send ` +
    'memories to the model you named, so nothing was sent. Run it outside the remote-only folder.')
}

function getAllToolDefinitions(): ToolDefinition[] {
  return [
    {
      name: 'plur_learn',
      description:
        'Create an engram — record a reusable learning, preference, or correction. ' +
        'A write is never suppressed by similarity: an exact restatement (same text after normalising case, whitespace and punctuation, same scope) REINFORCEs the existing engram (decision REINFORCE with existing_id; NOOP when learn.reinforce_exact is false), and anything merely SIMILAR ' +
        'is written and reported back in `dedup.near_duplicates` (closest existing engrams, their cosine scores, and ' +
        'a preview of each neighbour\'s own statement — read them before moving on; that is what they are for) ' +
        'so you can supersede or merge deliberately. High similarity is a reason to look, not a decision — cosine ' +
        'cannot tell a duplicate from a correction of it. ' +
        'Multi-agent note: in an orchestration that spawns subagents, have the PARENT session own plur_learn writes — ' +
        'spawned subagents should return their findings as text for the parent to persist, rather than each calling ' +
        'plur_learn (tool availability is not guaranteed in every subagent context).',
      annotations: { title: 'Learn', destructiveHint: false, idempotentHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          hints: HINTS_INPUT,
          statement: { type: 'string', description: 'ONE assertion, written so someone who was not there can act on it. Route the rest to the field whose job it is: the mechanism that makes it true goes in `rationale`, where it came from in `source`, when it applies in `tags`/`domain`. An "and also" means a second engram. Good: "Never name a client unless the user names them first, say the customer." Typical 100-300 chars; past ~600 you are carrying another field content. Length is a symptom, not the rule.' },
          type: {
            type: 'string',
            enum: ['behavioral', 'terminological', 'procedural', 'architectural'],
            description: 'Category of the engram',
          },
          scope: { type: 'string', description: 'Namespace, e.g. global, project:myapp' },
          domain: { type: 'string', description: 'Domain tag, e.g. software.deployment' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Searchable keyword tags — contribute to BM25/embedding recall, so concrete keywords pay off' },
          rationale: { type: 'string', description: 'The mechanism that makes the statement true, and therefore the condition under which it would STOP being true. One sentence. "Because the user said so on <date>" is a citation, not a mechanism: that belongs in `source`. This text is indexed, so a real mechanism also carries concrete nouns a future query can match. NOTE: constraints render without rationale, so a mechanism a prohibition needs the model to weigh must stay in the statement.' },
          source: { type: 'string', description: 'Origin of this knowledge (URL, conversation ref, etc.)' },
          structured_data: {
            type: 'object',
            description: 'The structured form of the memory (optional). `body`: when to apply, what to do, why, pitfalls, anchors — about 300 tokens at most; it is indexed for recall, so write the words a future task will contain. `kind`: what sort of memory this is (sets memory_class when none is given). `outcome`: only when the source states one. No other keys are accepted.',
            properties: {
              body: { type: 'string', description: 'Structured body: "When: … Asks: … Do: … Why: … Pitfalls: … Anchors: …". At most ~300 tokens (2,000 characters).' },
              kind: { type: 'string', enum: ['rule', 'tool', 'fact', 'preference', 'experience', 'failure_lesson'], description: 'rule = convention to follow; tool = pointer to a command/script/endpoint/file; fact = how something is; preference = a taste or style choice; experience = what happened in a past attempt; failure_lesson = what went wrong and what to avoid next time.' },
              outcome: { type: 'string', description: '"success" or "failure", or a short stated result. Only when the source says so — never guess.' },
            },
            additionalProperties: false,
          },
          pinned: { type: 'boolean', description: 'Always-load flag. If true, this engram bypasses the keyword-relevance gate at injection time. Use sparingly: meta-rules, safety conventions, core operating principles only. Pin only on the user\'s word. Where the owner reserved pinning (pinning.agents: request) the engram is stored unpinned with a pin request the owner reviews (the reply says so); with pinning.agents: deny the write is refused.' },
          commitment: { type: 'string', enum: ['exploring', 'leaning', 'decided', 'locked', 'draft'], description: 'How firmly the user has committed to this belief (default: leaning). `draft` marks the engram as pending human approval: core stores and RECALLS it normally but NEVER injects it, so an unapproved rule cannot shape agent behaviour. Retrieval stays open because reviewing something requires reading it.' },
          locked_reason: { type: 'string', description: 'Why this engram is locked (only meaningful when commitment=locked)' },
          valid_from: { type: 'string', description: 'ISO date (YYYY-MM-DD) the knowledge becomes valid — inject/recall skip the engram before this date' },
          valid_until: { type: 'string', description: 'ISO date (YYYY-MM-DD) the knowledge expires — inject/recall skip the engram after this date. Set this for any time-bound fact (offers, deadlines, temporary endpoints). When omitted, an explicit expiry phrase in the statement ("valid until 31 May 2026") is auto-parsed and echoed back' },
          supersedes: { type: 'array', items: { type: 'string' }, description: 'Engram IDs this statement intentionally replaces. Writes relations.supersedes on the new engram and the reverse superseded_by edge on each local target. Supersedes-linked pairs are skipped by tension scans — an intentional update is not a contradiction. Use when updating a standing fact (new version, changed rule) rather than contradicting it.' },
          session_id: { type: 'string', description: 'Session this write belongs to (from plur_session_start). Resolves the session default scope (incl. mid-session plur_session_scope changes) when no explicit scope is passed. Optional when one session is open. With none or several open and no session_id, NO session default applies: the write takes the unscoped path.' },
          measured_under: {
            type: 'object',
            description: 'Measurement context for numeric or benchmark-derived claims. Records the conditions under which the asserted value was measured — model, source_type, hardware, dataset, date. When present, the tension scanner does not treat two measurements from the same store taken under different configurations as a contradiction (the skipped pair is reported in the scan result). Omit for non-numeric engrams.',
            properties: {
              model: { type: 'string', description: 'Model or system variant (e.g. "claude-opus-4", "gpt-4o")' },
              source_type: { type: 'string', description: 'Source environment type (e.g. "local-git", "gitlab", "bench", "production")' },
              hardware: { type: 'string', description: 'Hardware or runtime tier (e.g. "M3-Pro-36GB", "A100", "CI-runner")' },
              dataset: { type: 'string', description: 'Dataset or workload identifier (e.g. "LongMemEval-S", "plur-bench-2026-Q2")' },
              date: { type: 'string', description: 'ISO date (YYYY-MM-DD) the measurement was taken' },
            },
          },
          attribution: {
            type: 'object',
            description:
              'Who is answerable for this memory. Every sub-field optional; OMIT rather than guess — a memory with no agent is honest, one with an invented agent is worse than none. Set asserted_by to "unidentified" when nobody is identified, rather than leaving it out: absence cannot be told apart from a memory written before this existed.',
            properties: {
              asserted_by: { type: 'string', description: 'Who or what asserted it. Any address: a local name, a Decentralized Identifier, or "unidentified".' },
              runtime: {
                type: 'object',
                description: 'The calling app, with its version. Leave it out: it is filled from the MCP initialize clientInfo. A value given here is kept as given instead.',
                properties: { name: { type: 'string' }, version: { type: 'string' } },
              },
              model: {
                type: 'object',
                description: 'The model behind the statement, if one was involved. Prompt TEXT is never stored, only a hash.',
                properties: {
                  name: { type: 'string' },
                  prompt_id: { type: 'string' },
                  prompt_version: { type: 'string' },
                  prompt_sha256: { type: 'string' },
                },
              },
              tool: {
                type: 'object',
                description: 'The writing tool. Defaults to plur-core.',
                properties: { name: { type: 'string' }, version: { type: 'string' } },
              },
              on_behalf_of: { type: 'string', description: 'The party the runtime acted for.' },
            },
          },
          claim_class: {
            type: 'string',
            enum: ['observed', 'documented', 'structural', 'asserted', 'inferred', 'revised'],
            description:
              'What KIND of claim this is, and the most useful single field for anyone later deciding how much to trust it. Use "asserted" when a PERSON stated it outright, "inferred" when YOU worked it out, "documented" when you took it from prose someone wrote, "observed" for a record of something that happened, "structural" when read off the shape of an artifact, "revised" for a rewrite. Omit only when it genuinely cannot be determined.',
          },
          license: {
            type: 'string',
            description:
              'Which licence governs reuse of this memory, as an SPDX-style identifier such as "cc-by-4.0" or "apache-2.0". Set it only when the user has actually said which licence applies — do NOT guess one. Left unset, a default applies that nobody chose, and a provenance record reports it as unchosen rather than presenting it as a decision.',
          },
          // Deliberately exposed to the LLM: without it an agent cannot mark
          // anything shareable, and packs built from agent-written memories
          // would be empty. `public` gates pack export and shared git sync, so
          // every path it opens (pack export, shared sync, remote push,
          // rescope, explicit update, outbox flush) scans the FULL engram —
          // statement plus every other field, `attribution` and `license`
          // included — before content leaves the machine. See
          // `engramContentFields` in core.
          readers: {
            type: 'string',
            description: 'Who may read this inside its scope: "author", or names separated by commas, a role as role:<name>, e.g. "ana, role:driver". Omit for everyone in the scope. Set it when the user says who may know ("keep this between us"). Say to the user that on this machine it is a filter, not a lock: anyone who can open the store files can read it. Such a memory stays on this machine.',
          },
          visibility: {
            type: 'string',
            enum: ['private', 'public', 'template'],
            description:
              'Who this memory is shared with beyond its scope. Defaults to "private": EXCLUDED from every exported pack and from shared git sync. The default does NOT keep a team-scope write on this machine — with visibility omitted, a write whose scope is a team store (e.g. group:acme/eng) still goes to that team store. Only an EXPLICIT "private" keeps such a write local (stored here with a warning, never sent to the team store). Set "public" only when the user has said this is shareable with others — it is their decision, not yours. Without "public" nothing an agent writes can appear in a pack.',
          },
        },
        required: ['statement'],
      },
      handler: async (args, plur) => {
        let session: string
        try { session = await _writeSession(args, plur) }
        catch (err) { if (err instanceof RootsDisagreeError) return err.refusal; throw err }
        const llm = llmFromEnv()
        // LLM-facing context. Fields not in inputSchema (knowledge_anchors,
        // dual_coding, abstract, derived_from, memory_class,
        // session_episode_id) stay in the engram spec and remain settable via
        // the Plur class / REST — just not asked of the LLM. Their feature
        // paths (meta-engram routing, etc.) are unaffected. `visibility` is
        // the one exception, see the schema.
        const context = {
          ...hintsOf(args),
          type: args.type as any,
          scope: args.scope as string | undefined,
          // .plur.yaml `domain:` as the default. Domain is not decorative:
          // scoreEngram counts every matching hierarchy segment as a FULL term
          // hit, double the weight of a statement word, so a missing domain
          // forfeits the strongest retrieval signal an author has. Explicit
          // argument always wins.
          domain: (args.domain as string | undefined) ?? readTrustedProjectConfig(plur).domain ?? undefined,
          source: args.source as string | undefined,
          tags: args.tags as string[] | undefined,
          rationale: args.rationale as string | undefined,
          // Validated in core (body/kind/outcome only, body ≤ ~300 tokens).
          structured_data: args.structured_data as LearnContext['structured_data'],
          commitment: args.commitment as any,
          locked_reason: args.locked_reason as string | undefined,
          // Quota-gated below, before the write — writing a NEW pinned engram
          // is the other normal way to create a pin besides `plur_pin`.
          pinned: args.pinned as boolean | undefined,
          // An MCP caller is an agent; core applies pinning.agents.
          actor: 'agent' as const,
          valid_from: args.valid_from as string | undefined,
          valid_until: args.valid_until as string | undefined,
          supersedes: args.supersedes as string[] | undefined,
          measured_under: args.measured_under as Record<string, string> | undefined,
          // Who is answerable, and what kind of claim this is.
          // Passed through untouched: we never invent an agent, and we never
          // guess a claim class the caller did not state.
          attribution: args.attribution as LearnContext['attribution'],
          claim_class: args.claim_class as LearnContext['claim_class'],
          license: args.license as LearnContext['license'],
          visibility: args.visibility as LearnContext['visibility'],
          ...(args.readers ? { readers: parseReaders(args.readers as string) } : {}),
          // Resolve which session's default scope governs this write —
          // explicit session_id first, else the lone open session. Never
          // persisted on the engram (LearnContext.session selects a scope, it
          // is not part of one). The workspace's answer where the session
          // gives none, or its roots changed.
          session,
          // The session recorded in sources[].session_id. Separate from
          // `session` above, which may be an internal registry key or
          // NO_SESSION and only selects the default scope.
          session_id: _resolveInjectionSession(args),
          llm,
          reinforce_exact_default: MCP_REINFORCE_EXACT_DEFAULT,
        }
        // learnRouted is PRIMARY so remote writes return the server-assigned id (a local placeholder breaks later
        // forget/feedback); sync learn() is the defense-in-depth FALLBACK; learnAsync is not used here.
        // Scope nudge: with a team store configured, an unscoped write that lands in a personal-family scope
        // (local, global, user:*, agent:*) without auto-routing gets a non-fatal hint; silent otherwise.
        const explicitScope = typeof args.scope === 'string' && args.scope.length > 0
        const scopeHint = (engramScope: string, wasRouted: boolean, delivery: string): { scope_hint?: string } => {
          // Fire on any non-shared landing scope, not just {local,global}, so a
          // user:alice personal scope also nudges when a team store is
          // configured.
          if (explicitScope || wasRouted || isSharedScope(engramScope)) return {}
          // The hint says the engram did NOT reach a shared store. A save that
          // went to a team store (delivery "remote") or is queued for one
          // ("outbox") — e.g. a personal `user:` scope backed by a remote
          // store, reached through a folder or session default — already did,
          // and an agent following the hint would save a duplicate. Only a save
          // that stayed on this machine, at a scope no team store holds, gets
          // the hint.
          if (delivery !== 'local') return {}
          let remote: Array<{ scope: string }> = []
          try { remote = plur.getWritableRemoteScopes() } catch { return {} }
          if (remote.length === 0) return {}
          if (remote.some(s => s.scope === engramScope)) return {}
          const scopes = remote.map(s => `"${s.scope}"`).join(', ')
          return { scope_hint:
            `Stored at "${engramScope}" because no scope was passed, but a team store is configured (${scopes}). ` +
            `If this is team/engineering knowledge, re-learn it with an explicit scope so it reaches the shared ` +
            `store; keep genuinely personal notes at the default scope.` }
        }

        // Missing-domain nudge: the domain-prefix channel is the only
        // routing signal that reliably clears the auto-route threshold — an
        // engram written without a `domain` is unroutable by construction and
        // falls to the personal default no matter what the covers say. Fire
        // only when routing was actually on the table: no explicit scope, the
        // write did NOT auto-route anyway, and at least one registered scope
        // declares covers to route against. Personal installs with no
        // covers-bearing scopes stay silent.
        const domainHint = (wasRouted: boolean): { domain_hint?: string } => {
          if (typeof args.domain === 'string' && args.domain.length > 0) return {}
          if (explicitScope || wasRouted) return {}
          let coversScopes: string[] = []
          try {
            coversScopes = plur.listScopeMetadata()
              .filter(md => (md.covers?.length ?? 0) > 0)
              .map(md => md.scope)
          } catch { return {} }
          if (coversScopes.length === 0) return {}
          return { domain_hint:
            `No domain set — without a dotted domain this engram cannot auto-route to a covers-declaring scope ` +
            `(${coversScopes.join(', ')}) and is harder to re-scope later. Set domain on every plur_learn, ` +
            `shape "<org>.<team>.<area>" (e.g. "plur.engineering.mcp") — see the domain convention in CLAUDE.md.` }
        }

        // Temporal validity echo: report the stored window back, and
        // when valid_until was auto-extracted from the statement (not passed
        // by the caller), confirm the parse loudly — extraction must never
        // silently guess.
        const temporalEcho = (engram: { temporal?: { valid_from?: string; valid_until?: string } }) => {
          const extracted = (engram as any).structured_data?._expiry_extracted as { valid_until: string; phrase: string } | undefined
          return {
            ...(engram.temporal?.valid_from ? { valid_from: engram.temporal.valid_from } : {}),
            ...(engram.temporal?.valid_until ? { valid_until: engram.temporal.valid_until } : {}),
            ...(extracted ? { expiry_note: `Parsed expiry phrase "${extracted.phrase}" from the statement → temporal.valid_until=${extracted.valid_until}. The engram stops injecting/recalling after that date. If this is wrong, re-learn with an explicit valid_until.` } : {}),
          }
        }

        // The write gate (core `admitWrite`), asked here so the reply can say
        // what it repaired. `toolSupplied` is what lets it cut tool-call
        // markup a model appended after the statement; text that merely
        // mentions such markup is kept. learnRouted asks the gate again and
        // finds nothing left to repair.
        const admission = plur.admitWrite({
          operation: 'learn', caller: 'plur_learn', statement: args.statement,
          fields: learnContextContent(context), toolSupplied: true,
        })
        if (!admission.ok) throw refusalError(admission)
        const statement = admission.statement!
        const said = changeWarnings(admission.changes, statement)
        const gateWarnings = said.length > 0 ? { warnings: said } : {}

        // A NEW pinned engram is the other way to create a pin, so it is held
        // to the same quota as `plur_pin`.
        //
        // Necessarily coarser than the `plur_pin` check: the engram does not
        // exist yet, so its rendered cost is not knowable here and this cannot
        // say "it would exceed by N". What it CAN say without guessing is that
        // there is no room at all. An exact pre-check would mean predicting
        // the cost of a record that has not been built.
        // A pin this caller may not make is refused (deny) or
        // becomes a request (request) in core; neither costs quota.
        const pinPolicy = context.pinned === true ? plur.pinPolicyFor('agent') : 'allow'
        if (pinPolicy === 'deny') return pinDeniedReply(new PinDeniedError(null, 'learn'))
        if (context.pinned === true && pinPolicy === 'allow') {
          const q = await plur.pinnedQuota()
          if (q.free <= 0) {
            return {
              success: false,
              error: 'pinned_quota_exceeded',
              quota: q.quota,
              used: q.used,
              free: q.free,
              pinned_count: q.count,
              note: 'The pinned set has no room left, so this engram cannot be pinned — a pin that does not fit is dropped at injection time, which is the silent failure the quota exists to prevent. Learn it unpinned (drop `pinned`), or unpin something first with plur_pin {list:true} to see the set and its costs, or raise `injection_budget` / `injection.pinned_ratio` in ~/.plur/config.yaml. The statement was NOT stored — re-send it once you have decided.',
            }
          }
        }

        try {
          const engram = await plur.learnRouted(statement, context)
          // Where the engram went. Read off the returned object before
          // anything copies it — a copy loses the remote-confirmed evidence.
          const delivered = plur.deliveryOf(engram, context?.scope)
          const isOutbox = !!(engram as any).structured_data?._outbox
          const demoted = (engram as any).structured_data?._demoted as { from: string; to: string; patterns: string } | undefined
          const routed = (engram as any).structured_data?._routed as { scope: string; confidence: number; reason: string } | undefined
          // The mirror of `_routed` — a shared scope matched this write's
          // content but was deliberately not adopted.
          const routeRefused = (engram as any).structured_data?._routeRefused as { scope: string; confidence: number; reason: string } | undefined
          mcpCanary.signal('learn_activity')
          // Opt-in, content-free engagement counter (default-off; no statement text).
          recordTelemetry('learn')
          // Near-duplicate REPORTING. This path only has exact content-hash
          // dedup — learnAsync, and with it the similarity pass, is reachable
          // solely from plur_learn_batch — so near-duplicates are reported
          // here. Reporting only: never blocks or alters the write, and runs
          // after it so a reporting failure cannot cost a memory.
          const dedup = isOutbox
            ? undefined
            // Excluded by the id recall gives the saved row: a team row
            // comes back namespaced, so its bare id would neither exclude it
            // nor — when a local engram shares that bare id — spare the twin.
            : await plur.nearDuplicates(statement, context, plur.readIdFor(engram))

          // Redraft detection. Superseding an engram written only minutes ago
          // is not a correction — it is a redraft, and it leaves a chain of
          // near-identical records behind. Cosine cannot catch this: every
          // link in such a chain carries `supersedes`, so a similarity gate
          // never fires, and the writes are genuinely different text.
          // Reported, never blocked — the write may well be right.
          // Engram records carry no creation timestamp — only
          // activation.last_accessed, which is a date and moves on read. The
          // ID does carry the mint date, in either ENG-YYYY-MM-DD-NNN or
          // ENG-YYYY-MMDD-NNN form (optionally with a store prefix), and
          // same-day is the resolution this needs. No I/O, so it cannot fail.
          const redraft = (() => {
            const ids = args.supersedes as string[] | undefined
            if (!ids?.length) return undefined
            const today = new Date().toISOString().slice(0, 10)
            const sameDay = ids.filter(id => {
              const m = /(\d{4})-(\d{2})-?(\d{2})/.exec(id)
              return m ? `${m[1]}-${m[2]}-${m[3]}` === today : false
            })
            if (!sameDay.length) return undefined
            return {
              superseded_today: sameDay,
              note: 'You are replacing an engram minted today — that is a redraft, not a correction, and it leaves a chain of near-identical records behind. Think the assertion through once and write it once. If the earlier one was simply wrong, retire it with plur_forget instead of stacking another supersede.',
            }
          })()
          return {
            // Report the id in the form plur_recall hands back, so a caller
            // that records what it just learned and passes it to
            // plur_feedback / plur_forget is holding an id shape the read side
            // actually produces. An outbox engram is excluded: it is sitting in
            // the LOCAL store under a local id until the retry lands, and that
            // is the id recall returns for it. So is a held save.
            id: isOutbox || heldBy(engram) ? engram.id : plur.readIdFor(engram), statement: engram.statement,
            scope: engram.scope, type: engram.type,
            pinned: (engram as any).pinned === true,
            // See the note on recall results: same fact, not same record.
            content_hash: (engram as { content_hash?: string }).content_hash,
            // What the write gate repaired before storing. Never blocking.
            ...gateWarnings,
            // An absorbed duplicate (content-hash or cross-scope recurrence)
            // hands back the EXISTING engram with write_count bumped; reporting
            // it as 'ADD' would claim a new memory exists when none was
            // written. Same vocabulary as plur_learn_batch.
            ...learnDecision(engram, plur),
            // Always present. The warning sits BEFORE the others so a
            // more specific `warning` below (outbox, demotion, refusal) still
            // wins that key; `delivery_warning` keeps this one either way.
            delivery: delivered.delivery,
            destination: delivered.destination,
            // Which server holds it (normalized endpoint, no userinfo), when
            // delivery is remote and this process can tell.
            ...(delivered.host ? { delivered_to: delivered.host } : {}),
            ...(delivered.server_id ? { server_id: delivered.server_id } : {}),
            ...(delivered.held_for_review ? { held_for_review: true } : {}),
            // Why it was queued (rejected token vs unreachable server).
            ...(delivered.reason ? { delivery_reason: delivered.reason, delivery_reason_code: delivered.reason_code } : {}),
            ...(delivered.warning ? { delivery_warning: delivered.warning, warning: delivered.warning } : {}),
            ...saveExtensionFields(engram, plur),
            ...(dedup?.near_duplicates?.length ? { dedup } : {}),
            ...(redraft ? { redraft } : {}),
            ...(context.pinned === true ? pinRequestReply(engram) : {}),
            ...(() => { const c = composeHints(statement, context?.rationale, context?.source); return c ? { composition: c } : {} })(),
            ...temporalEcho(engram),
            ...scopeHint(engram.scope, !!routed, delivered.delivery),
            ...domainHint(!!routed),
            ...(isOutbox ? { outbox: true, warning: delivered.reason ?? 'Remote write failed; engram queued locally for retry on next session start or plur_sync.' } : {}),
            ...(demoted ? { demoted: true, requested_scope: demoted.from, warning: `Sensitive content (${demoted.patterns}) detected — stored at "${demoted.to}"/private instead of the requested shared scope "${demoted.from}". If this is a false positive, re-scope deliberately.` } : {}),
            ...(routed ? { routed: { scope: routed.scope, confidence: routed.confidence, reason: routed.reason }, info: `No scope was provided; auto-routed to "${routed.scope}" (confidence ${routed.confidence}) because its content matched that scope's covers. Pass an explicit scope to override.` } : {}),
            // A shared scope matched but was NOT adopted. Said plainly, as a
            // `warning` rather than an `info`, because it changes what the
            // caller should do next rather than merely reporting where the
            // write went.
            ...(routeRefused ? (() => {
              const why = describeRefusedRoute(routeRefused.scope)
              return { route_refused: { scope: routeRefused.scope, confidence: routeRefused.confidence, reason: routeRefused.reason, kind: why.kind }, warning: `No scope was provided. This content matched ${why.what} (confidence ${routeRefused.confidence}), but ${why.rule} — it was stored at "${engram.scope}" instead. If it belongs there, pass scope: "${routeRefused.scope}" explicitly, or move it with plur_rescope.` }
            })() : {}),
          }
        } catch (err) {
          // A remote-only folder's refusal is the answer, not a failure to
          // retry locally: nothing may be kept on this machine there.
          if (err instanceof RemoteOnlyWriteError) throw err
          // So is an extension's: saving another way would go around it.
          if (err instanceof ExtensionRefusedError) throw err
          if (err instanceof PinDeniedError) return pinDeniedReply(err)
          // learnRouted saves to outbox on remote failure, so this
          // path should rarely be reached. Keep as defense-in-depth.
          const engram = await plur.learn(statement, context)
          const delivered = plur.deliveryOf(engram, context?.scope)
          const isOutbox = !!(engram as any).structured_data?._outbox
          const routedFallback = (engram as any).structured_data?._routed as { scope: string; confidence: number; reason: string } | undefined
          mcpCanary.signal('learn_activity')
          // Opt-in, content-free engagement counter (default-off; no statement text).
          recordTelemetry('learn')
          return {
            // Report the namespaced form, as on the happy path, so a caller
            // holding this id can pass it to plur_forget / plur_feedback.
            // Outbox engrams stay local-form (same rule as the happy path).
            id: isOutbox ? engram.id : plur.readIdFor(engram), statement: engram.statement,
            scope: engram.scope, type: engram.type, ...learnDecision(engram, plur),
            ...gateWarnings,
            ...(context.pinned === true ? pinRequestReply(engram) : {}),
            delivery: delivered.delivery,
            destination: delivered.destination,
            ...(delivered.host ? { delivered_to: delivered.host } : {}),
            ...(delivered.server_id ? { server_id: delivered.server_id } : {}),
            ...(delivered.held_for_review ? { held_for_review: true } : {}),
            ...(delivered.reason ? { delivery_reason: delivered.reason, delivery_reason_code: delivered.reason_code } : {}),
            ...(delivered.warning ? { delivery_warning: delivered.warning } : {}),
            ...temporalEcho(engram),
            ...scopeHint(engram.scope, !!routedFallback, delivered.delivery),
            ...domainHint(!!routedFallback),
            ...(isOutbox ? { outbox: true } : {}),
            // The routed write can fail for reasons that have nothing to do
            // with a remote (a local lock, a store error), and learn() only
            // queues when the scope is remote-backed. Say what actually
            // happened.
            warning: isOutbox
              ? `Remote write failed (${(err as Error).message}); engram queued for retry.`
              : `Routed write failed (${(err as Error).message}); stored through the local learn() fallback at "${engram.scope}".`,
          }
        }
      },
    },

    {
      name: 'plur_learn_batch',
      description:
        'Create many engrams in one call — the batch form of plur_learn. Accepts an array of engram objects and ' +
        'writes them sequentially through the SAME dedup + policy pipeline as plur_learn (content-hash NOOP → semantic ' +
        'recall → LLM duplicate check, or local cosine REPORTING when no LLM is configured). A batch NEVER overwrites ' +
        'an existing memory: when the duplicate checker says an item should replace or be merged into an existing ' +
        'memory, the item is saved as its own memory instead (decision ADD), linked to that memory, and its result ' +
        'carries `likely_duplicate_of` { id, checker_decision: UPDATE | MERGE, note }; the existing memory is unchanged. ' +
        'A checker NOOP writes nothing and returns the existing id. Exact-hash dedup ' +
        'also applies WITHIN the batch: a statement duplicating an earlier item in the same array resolves to NOOP ' +
        'against it. Similarity never suppresses a write — each result carries `dedup.mode` (llm | cosine | lexical | hash-only) ' +
        'and, when similarity ran, `dedup.near_duplicates`. Read dedup.mode before trusting an ADD: hash-only means ' +
        '"not identical", NOT "not a duplicate". Returns `ids` aligned 1:1 with the input array ' +
        '(ids[i] is the engram id for input i, or null if input i failed), the per-item decisions (each carrying its ' +
        'input_index), aggregate stats, and any per-item failures (each with its input index) — a single bad item ' +
        'does not abort the batch. Use this when an orchestration fans out and wants to persist consolidated findings without N ' +
        'separate calls. LLM dedup calls are capped (default 50, override with max_llm_calls) to bound bulk-import cost. ' +
        'Each item is written through the same routed path as plur_learn (learnRouted), resolves the same ' +
        'session default scope (pass `session_id` when several sessions are open) and the same .plur.yaml domain ' +
        'default, and a `pinned` item is refused with pinned_quota_exceeded when the pinned set has no room — ' +
        'reported in `failures`, the rest of the batch still written. Each item takes `visibility` as plur_learn ' +
        'does: omitted, an item whose scope is a team store still goes to that team store; an explicit "private" keeps ' +
        'it on this machine.',
      // A batch never overwrites or deletes an existing memory (see the
      // description), so it is not destructive and stays behind plur_admin.
      annotations: { title: 'Learn (batch)', destructiveHint: false, idempotentHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          engrams: {
            type: 'array',
            description: 'Engram objects to persist. Each requires `statement`; the other fields mirror plur_learn.',
            items: {
              type: 'object',
              properties: {
                statement: { type: 'string', description: 'ONE assertion, written so someone who was not there can act on it. Route the rest to the field whose job it is: the mechanism that makes it true goes in `rationale`, where it came from in `source`, when it applies in `tags`/`domain`. An "and also" means a second engram. Good: "Never name a client unless the user names them first, say the customer." Typical 100-300 chars; past ~600 you are carrying another field content. Length is a symptom, not the rule.' },
                type: { type: 'string', enum: ['behavioral', 'terminological', 'procedural', 'architectural'], description: 'Category of the engram' },
                scope: { type: 'string', description: 'Namespace, e.g. global, project:myapp' },
                domain: { type: 'string', description: 'Domain tag, e.g. software.deployment' },
                tags: { type: 'array', items: { type: 'string' }, description: 'Searchable keyword tags — contribute to BM25/embedding recall' },
                rationale: { type: 'string', description: 'Why this knowledge matters — also enters the search corpus' },
                source: { type: 'string', description: 'Origin of this knowledge (URL, conversation ref, etc.)' },
                pinned: { type: 'boolean', description: 'Always-load flag. Use sparingly: meta-rules, safety conventions, core principles.' },
                commitment: { type: 'string', enum: ['exploring', 'leaning', 'decided', 'locked', 'draft'], description: 'How firmly the user has committed (default: leaning). `draft` marks the engram as pending human approval: core stores and RECALLS it normally but NEVER injects it, so an unapproved rule cannot shape agent behaviour. Retrieval stays open because reviewing something requires reading it.' },
                valid_from: { type: 'string', description: 'ISO date (YYYY-MM-DD) the knowledge becomes valid' },
                valid_until: { type: 'string', description: 'ISO date (YYYY-MM-DD) the knowledge expires' },
                visibility: VISIBILITY_INPUT,
                measured_under: {
                  type: 'object',
                  description: 'Measurement context for numeric/benchmark claims. Fields: model, source_type, hardware, dataset, date.',
                  properties: {
                    model: { type: 'string' },
                    source_type: { type: 'string' },
                    hardware: { type: 'string' },
                    dataset: { type: 'string' },
                    date: { type: 'string' },
                  },
                },
              },
              required: ['statement'],
            },
          },
          max_llm_calls: { type: 'number', description: 'Max LLM dedup calls across the whole batch (default 50). Once spent, remaining items fall back to the local cosine path (no API cost); the dedup.mode on each result says which ran. Pass a large number to opt out.' },
          session_id: { type: 'string', description: 'Session these writes belong to (from plur_session_start). Resolves the session default scope for items without an explicit scope, exactly as plur_learn does. Optional when one session is open. With none or several open and no session_id, NO session default applies: the write takes the unscoped path.' },
        },
        required: ['engrams'],
      },
      handler: async (args, plur) => {
        const llm = llmFromEnv()
        const raw = Array.isArray(args.engrams) ? (args.engrams as Array<Record<string, any>>) : []
        if (raw.length === 0) {
          return { ids: [], results: [], stats: { added: 0, updated: 0, merged: 0, noops: 0, failed: 0 }, failures: [], warning: 'No engrams provided — pass a non-empty `engrams` array.' }
        }
        // Same context derivation as plur_learn: the session is resolved once
        // for the whole call, the .plur.yaml domain is the default when an
        // item names none, and an explicit value wins.
        let batchSession: string
        try { batchSession = await _writeSession({ ...args, scope: undefined }, plur, undefined, false, raw.every(e => typeof e.scope === 'string' && e.scope.trim() !== '')) }
        catch (err) { if (err instanceof RootsDisagreeError) return err.refusal; throw err }
        const projectDomain = readTrustedProjectConfig(plur).domain ?? undefined
        // The write gate per item, as in plur_learn: the repairs are reported
        // under `warnings`, and an item it refuses is a per-item failure with
        // the real cause; the rest of the batch is still written.
        const gateWarnings: string[] = []
        const gateRefused = new Map<number, string>()
        const items = raw.map((e, i) => ({
          statement: (() => {
            const admission = plur.admitWrite({ operation: 'learn', caller: 'plur_learn_batch', statement: e.statement, toolSupplied: true })
            if (!admission.ok) { gateRefused.set(i, admission.reason); return String(e.statement ?? '') }
            if (typeof e.scope === 'string' && e.scope.trim() === '') gateRefused.set(i, BLANK_SCOPE)
            for (const w of changeWarnings(admission.changes, admission.statement)) gateWarnings.push(`engrams[${i}]: ${w}`)
            return admission.statement!
          })(),
          context: {
            type: e.type,
            scope: e.scope as string | undefined,
            domain: (e.domain as string | undefined) ?? projectDomain,
            session: batchSession,
            source: e.source as string | undefined,
            tags: e.tags as string[] | undefined,
            rationale: e.rationale as string | undefined,
            commitment: e.commitment,
            pinned: e.pinned as boolean | undefined,
            visibility: e.visibility as LearnContext['visibility'],
            // An MCP caller is an agent; core applies pinning.agents.
            actor: 'agent' as const,
            valid_from: e.valid_from as string | undefined,
            valid_until: e.valid_until as string | undefined,
            measured_under: e.measured_under as Record<string, string> | undefined,
            // Batch writes are session writes too — without this every engram
            // from plur_learn_batch lands with sources[].session_id null.
            session_id: _resolveInjectionSession(args),
            reinforce_exact_default: MCP_REINFORCE_EXACT_DEFAULT,
          },
        }))
        const maxLlmCalls = typeof args.max_llm_calls === 'number' ? args.max_llm_calls : undefined
        // The pinned-quota gate plur_learn applies, per item, so the batch
        // cannot pin past a full quota. Same coarse predicate as plur_learn —
        // "no room at all" — but against the room LEFT after the pinned items
        // admitted before this one, so a batch cannot claim the same free room
        // several times. Each admitted pinned item's estimated cost is
        // subtracted as the batch is walked; a refused item is a per-item
        // failure, the rest of the batch is still written.
        // A refused save is named by its position: its text can hold the credential it was refused for.
        const gateFailures: Array<{ index: number; statement?: string; error: string }> = [...gateRefused].map(([index, error]) => ({ index, error }))
        let admitted: number[] = items.map((_, i) => i).filter(i => !gateRefused.has(i))
        // Only a pin this caller may make costs quota; a denied
        // one fails in core per item, a requested one is stored unpinned.
        if (items.some(it => it.context.pinned === true) && plur.pinPolicyFor('agent') === 'allow') {
          const q = await plur.pinnedQuota()
          let free = q.free
          admitted = []
          items.forEach((it, i) => {
            if (gateRefused.has(i)) return
            if (it.context.pinned !== true) { admitted.push(i); return }
            if (free <= 0) {
              const claimed = q.free - free
              gateFailures.push({
                index: i,
                statement: String(it.statement ?? '').slice(0, 80),
                error: `pinned_quota_exceeded: the pinned set has no room (quota ${q.quota}, used ${q.used}` +
                  `${claimed > 0 ? `, plus ~${claimed} claimed by earlier pinned items in this batch` : ''}); ` +
                  'this item was NOT stored — learn it unpinned or unpin something first (plur_pin {list:true}).',
              })
              return
            }
            admitted.push(i)
            free -= _estimatePinnedCost(it.statement, it.context)
          })
        }
        const batchOut = admitted.length === 0
          ? { results: [], stats: { added: 0, updated: 0, merged: 0, noops: 0, failed: 0 }, failures: [] }
          : await plur.learnBatch(
              admitted.map(i => items[i]),
              llm,
              maxLlmCalls !== undefined ? { maxLlmCalls } : undefined,
            )
        // Map positions in the admitted sub-array back to input positions, so
        // `ids`, `input_index` and `failures[].index` stay aligned 1:1 with the
        // caller's array.
        const results = batchOut.results.map(r => ({
          ...r, input_index: r.input_index !== undefined ? admitted[r.input_index] : undefined,
        }))
        const failures = [
          ...batchOut.failures.map(({ statement, refused, ...f }) => ({ ...f, ...(refused ? {} : { statement }), index: admitted[f.index] ?? f.index })),
          ...gateFailures,
        ].sort((a, b) => a.index - b.index)
        const stats = { ...batchOut.stats, failed: (batchOut.stats.failed ?? 0) + gateFailures.length }
        mcpCanary.signal('learn_activity')
        // Opt-in, content-free engagement counter (default-off; no statement text).
        recordTelemetry('learn')
        // `ids` is aligned 1:1 with the INPUT array: ids[i] is the engram id for
        // input i, or null if input i failed (see failures[]). Built from
        // input_index, because `results` is compacted past failures and would
        // shift later ids onto the wrong inputs.
        //
        // Ids are reported in the namespaced form plur_recall returns, as
        // plur_learn does. An outbox engram is excluded — it sits in the LOCAL
        // store under a local id until the retry lands, and that is what recall
        // returns for it.
        const ids: (string | null)[] = raw.map(() => null)
        for (const r of results) {
          if (r.input_index !== undefined) {
            const isOutbox = !!(r.engram as any).structured_data?._outbox
            ids[r.input_index] = isOutbox ? r.engram.id : plur.readIdFor(r.engram)
          }
        }
        // Missing-domain nudge, batch form: aggregate count instead of a
        // per-item echo. Same gate as plur_learn — only items that passed
        // neither a domain nor an explicit scope, and only when at least one
        // registered scope declares covers to route against.
        let batchDomainHint: { domain_hint?: string } = {}
        // Parity with the single-item gate, which has FOUR conditions: an item
        // with no domain and no scope that nonetheless AUTO-ROUTED gets no
        // nudge. A no-domain item reaches the ranker's 0.5 threshold on three
        // matching tags alone (3 × WEIGHT_TAG = 1.5, the same total a domain
        // match scores). Without this check the same write would get a nudge in
        // a batch and none on its own.
        //
        // `_routed` is per-RESULT, not per-input, so the routed set is built
        // from `results` and mapped back through `input_index` — the same
        // alignment `ids` above needs, and for the same reason: `results` is
        // compacted past failures.
        const routedInputs = new Set<number>()
        for (const r of results) {
          const routed = (r.engram as { structured_data?: { _routed?: unknown } }).structured_data?._routed
          if (routed !== undefined && r.input_index !== undefined) routedInputs.add(r.input_index)
        }
        const noDomainCount = raw.filter((e, i) =>
          !(typeof e.domain === 'string' && e.domain.length > 0) &&
          !(typeof e.scope === 'string' && e.scope.length > 0) &&
          !routedInputs.has(i)).length
        if (noDomainCount > 0) {
          try {
            const coversScopes = plur.listScopeMetadata()
              .filter(md => (md.covers?.length ?? 0) > 0)
              .map(md => md.scope)
            if (coversScopes.length > 0) {
              batchDomainHint = { domain_hint:
                `${noDomainCount} of ${raw.length} item(s) had no domain and no explicit scope — they cannot ` +
                `auto-route to a covers-declaring scope (${coversScopes.join(', ')}) and are harder to re-scope ` +
                `later. Set domain on every item, shape "<org>.<team>.<area>" — see the domain convention in CLAUDE.md.` }
            }
          } catch { /* advisory only — never fail the batch over a hint */ }
        }
        // A per-result key is not a signal in a batch of fifty. The refusal
        // changes what the caller should do next, so it is also summarised at
        // the top level, where `warning` already is.
        const refusedScopes = [...new Set(results
          .map(r => ((r.engram as any).structured_data?._routeRefused as { scope: string } | undefined)?.scope)
          .filter((sc): sc is string => typeof sc === 'string'))]
        const refusedCount = results.filter(r => (r.engram as any).structured_data?._routeRefused !== undefined).length
        const warnings: string[] = []
        if (failures.length > 0) {
          warnings.push(`${failures.length} of ${raw.length} engram(s) failed to persist; the rest were written.`)
        }
        if (refusedCount > 0) {
          warnings.push(
            `${refusedCount} of ${raw.length} engram(s) had no scope and matched ` +
            `${refusedScopes.map(sc => describeRefusedRoute(sc).what).join('; ')} — unscoped writes are never ` +
            `auto-routed into a shared store or into a remote personal namespace that is not verifiably yours, so ` +
            `they were stored at the local default instead. Pass an explicit scope on those items if they belong ` +
            `there, or move them with plur_rescope.`)
        }

        // Pinned items stored unpinned with a pin request.
        const pinRequests = results
          .filter(r => r.input_index !== undefined && (raw[r.input_index] as { pinned?: unknown })?.pinned === true && pinRequestOf(r.engram as never))
          .map(r => ids[r.input_index!]!)
        return {
          ids,
          ...(pinRequests.length > 0 ? { pin_requests: pinRequests, pin_note: PIN_REQUEST_NOTE } : {}),
          results: results.map((r) => {
            const isOutbox = !!(r.engram as any).structured_data?._outbox
            // The batch mirror of what plur_learn reports: a write that routed
            // into a store the caller never named (`_routed`), or was declined
            // from a shared one (`_routeRefused`), is signalled per item.
            const routed = (r.engram as any).structured_data?._routed as { scope: string; confidence: number; reason: string } | undefined
            const routeRefused = (r.engram as any).structured_data?._routeRefused as { scope: string; confidence: number; reason: string } | undefined
            // Where each item landed, as plur_learn says it: the default
            // server deadline sends more team items to the outbox.
            const requested = r.input_index !== undefined ? (raw[r.input_index] as { scope?: unknown } | undefined)?.scope : undefined
            const delivered = plur.deliveryOf(r.engram, typeof requested === 'string' ? requested : undefined)
            return {
            input_index: r.input_index,
            id: isOutbox || heldBy(r.engram) ? r.engram.id : plur.readIdFor(r.engram),
            ...saveExtensionFields(r.engram, plur),
            delivery: delivered.delivery,
            destination: delivered.destination,
            ...(delivered.reason ? { delivery_reason: delivered.reason, delivery_reason_code: delivered.reason_code } : {}),
            ...(delivered.warning ? { delivery_warning: delivered.warning } : {}),
            statement: r.engram.statement,
            scope: r.engram.scope,
            type: r.engram.type,
            decision: r.decision,
            ...(r.existing_id ? { existing_id: r.existing_id } : {}),
            ...(r.decision === 'REINFORCE' && r.input_index !== undefined
              ? { reinforced: { existing_statement: r.engram.statement, swallowed: String(raw[r.input_index]?.statement ?? '') } }
              : {}),
            // Batch learning never overwrites: the checker's UPDATE/MERGE
            // became a linked ADD, said here in plain words.
            ...(r.likely_duplicate_of ? { likely_duplicate_of: r.likely_duplicate_of } : {}),
            // A draft whose review item could not be opened: said, not only logged.
            ...(r.tensions?.length ? { tensions: r.tensions } : {}),
            ...(r.review_error ? { review_error: r.review_error } : {}),
            // Report the dedup result so "anything below the bar is still
            // reported" is observable by the caller.
            ...(r.dedup ? { dedup: r.dedup } : {}),
            ...(routed ? { routed: { scope: routed.scope, confidence: routed.confidence, reason: routed.reason } } : {}),
            ...(routeRefused ? { route_refused: { scope: routeRefused.scope, confidence: routeRefused.confidence, reason: routeRefused.reason } } : {}),
          }
          }),
          stats,
          ...batchDomainHint,
          ...(failures.length > 0 ? { failures } : {}),
          ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
          // What the write gate repaired before storing, per item. Never blocking.
          ...(gateWarnings.length > 0 ? { warnings: gateWarnings } : {}),
        }
      },
    },

    {
      name: 'plur_recall',
      description: 'Use this to find memories relevant to a topic or question — not plur_similarity_search, which returns raw cosine scores for duplicate checks, and not plur_get, which fetches engrams by a known id. Search engrams by topic. Default mode is hybrid (BM25 + local embeddings via RRF) — set mode:"keyword" for BM25-only. Local search plus, when a configured enterprise store is part of the current project/work — or when the scope (or the default scope this session registered itself) is a personal user: scope and a remote store is configured with that same scope (exact match, case-insensitive; a call that names a personal scope contacts no other store, not even one set to dial: always) — one live timeout-bounded recall per remote host merged in (a `remote_stores` block + warning appears when a host is degraded; no host configured or implicated = fully local). Note: a project-scope filter also returns personal-family engrams (local, global, user:*, agent:*); an explicit scope=global recall returns ALL personal-family engrams — wider than scope=global INJECT, which is targeted to the global namespace only.',
      annotations: { title: 'Recall', readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query to find relevant engrams' },
          hints: HINTS_INPUT,
          mode: { type: 'string', enum: ['hybrid', 'keyword'], description: 'Search mode — hybrid (default): BM25 + embeddings via RRF; keyword: BM25-only (faster, embeddings-independent). budget, caller_session_id and include_episodes apply to hybrid mode only — in keyword mode use limit to bound results.' },
          scope: { type: 'string', description: 'Filter by scope (also includes global)' },
          domain: { type: 'string', description: 'Filter by domain prefix' },
          limit: { type: 'number', description: 'Max results to return (default 20)' },
          budget: { type: 'object', description: 'Budget constraints for sub-agents. Hybrid mode only — ignored when mode:"keyword".', properties: { max_tokens: { type: 'number' }, max_results: { type: 'number' } } },
          caller_session_id: { type: 'string', description: 'Session ID of calling agent for budget enforcement. Hybrid mode only — ignored when mode:"keyword".' },
          include_replaced: { type: 'boolean', description: 'Also return memories a correction replaced (marked) or that lost a confirmed contradiction. Default false: only the current one.' },
          include_episodes: { type: 'boolean', description: 'If true, include linked episode summaries for each engram (SP2 episodic anchoring). Hybrid mode only — ignored when mode:"keyword".' },
          session_id: { type: 'string', description: 'Session this recall belongs to (from plur_session_start). Its default scope (incl. mid-session plur_session_scope changes) sets the remote dialing context when no explicit scope filter is passed. Optional when one session is open; with none or several open and no session_id, no session default applies.' },
        },
        required: ['query'],
      },
      handler: recallHandler,
    },

    {
      name: 'plur_inject',
      description: 'Get a scored context injection for a task — returns directives and considerations within token budget. mode "keyword" (default): BM25 only, local store only; mode "hybrid": BM25 + embeddings, plus the live team-store leg when one is configured (falls back to BM25 if embeddings are unavailable).',
      annotations: { title: 'Inject', readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'The task description to inject context for' },
          hints: HINTS_INPUT,
          mode: { type: 'string', enum: ['keyword', 'hybrid'], description: 'Selection mode — keyword (default): BM25 only, local store only; hybrid: BM25 + embeddings and the team-store leg, with mode/degraded_reason/remote fields in the reply.' },
          budget: { type: 'number', description: 'Token budget for injection (default: injection_budget in config.yaml, 4000 when unset)' },
          scope: { type: 'string', description: 'Scope filter for engram selection' },
          session_id: { type: 'string', description: 'Session this injection belongs to (from plur_session_start). Optional when one session is open. With none or several open and no session_id, no session default applies and the injection is not attributed to any session.' },
        },
        required: ['task'],
      },
      handler: injectHandler,
    },

    {
      name: 'plur_inject_hybrid',
      description: '[Deprecated since 0.24.1 — use plur_inject with mode: "hybrid". Alias kept for one release.] Hybrid injection — BM25 + embeddings for better context selection. Falls back to BM25 if embeddings unavailable.',
      annotations: { title: 'Inject (hybrid) [deprecated alias]', readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'The task description to inject context for' },
          hints: HINTS_INPUT,
          budget: { type: 'number', description: 'Token budget for injection (default: injection_budget in config.yaml, 4000 when unset)' },
          scope: { type: 'string', description: 'Scope filter for engram selection' },
          session_id: { type: 'string', description: 'Session this injection belongs to (from plur_session_start). Optional when one session is open. With none or several open and no session_id, no session default applies and the injection is not attributed to any session.' },
        },
        required: ['task'],
      },
      // True forwarder: the reply is exactly plur_inject's with mode "hybrid";
      // the deprecation goes to the log, not into the reply.
      handler: async (args, plur) => {
        console.error('[plur:warning]', INJECT_HYBRID_DEPRECATION)
        return await injectHandler({ ...args, mode: 'hybrid' }, plur)
      },
    },

    {
      name: 'plur_feedback',
      description: 'Rate an engram\'s usefulness — trains injection relevance over time. Supports single or batch mode.',
      annotations: { title: 'Feedback', destructiveHint: false, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Engram ID (single mode)' },
          signal: {
            type: 'string',
            enum: ['positive', 'negative', 'neutral'],
            description: 'Feedback signal (single mode)',
          },
          store: {
            type: 'string',
            description: 'Which store holds it: "primary" for the local store, or a remote scope like "group:plur/plur-ai/engineering". Required when the same engram ID exists in multiple stores. In batch mode, for every signal without its own.',
          },
          scope: { type: 'string', description: 'Older name for store.' },
          payload: { description: 'What else is known about the outcome, for installed extensions: any JSON up to 8 KB (single mode).' },
          hints: HINTS_INPUT,
          injection_id: { type: 'string', description: 'The injection_id of the plur_recall or plur_inject reply this rating is about (optional; in batch mode, for every signal without its own).' },
          signals: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Engram ID' },
                signal: { type: 'string', enum: ['positive', 'negative', 'neutral'] },
                store: { type: 'string', description: 'Which store holds it (optional).' },
                scope: { type: 'string', description: 'Older name for store.' },
                injection_id: { type: 'string', description: 'The injection this rating is about (optional).' },
              },
              required: ['id', 'signal'],
            },
            description: 'Batch feedback signals',
          },
        },
      },
      handler: async (args, plur) => {
        // Batch mode
        if (args.signals && Array.isArray(args.signals)) {
          const results: Array<{ id: string; signal: string; success: boolean; error?: string }> = []
          const summary = { positive: 0, negative: 0, neutral: 0 }
          for (const { id, signal, injection_id = args.injection_id as string | undefined, ...own } of args.signals as Array<{ id: string; signal: 'positive' | 'negative' | 'neutral'; store?: string; scope?: string; injection_id?: string }>) {
            try {
              const store = namedStore(own, 'plur_feedback') ?? namedStore(args, 'plur_feedback')
              await plur.feedback(id, signal, { ...(store !== undefined ? { store } : {}), ...(injection_id ? { injectionId: injection_id } : {}) })
              results.push({ id, signal, success: true })
              summary[signal]++
            } catch (err: any) {
              results.push({ id, signal, success: false, error: err.message })
            }
          }
          return { mode: 'batch', results, summary }
        }
        // Single mode
        try {
          const { warnings } = await plur.feedback(args.id as string, args.signal as 'positive' | 'negative' | 'neutral',
            { store: namedStore(args, 'plur_feedback'), ...(args.injection_id ? { injectionId: args.injection_id as string } : {}), ...(args.payload !== undefined ? { payload: args.payload } : {}), ...hintsOf(args) })
          return { success: true, id: args.id, signal: args.signal, ...(warnings.length > 0 ? { warnings } : {}) }
        } catch (err: any) {
          if (err.message?.includes('readonly store')) {
            return { success: false, id: args.id, signal: args.signal, note: 'Engram is in a readonly store. Feedback noted for this session but not persisted.' }
          }
          throw err
        }
      },
    },

    {
      name: 'plur_pin',
      description: 'Toggle the always-load (pinned) flag on an engram. Pinned engrams bypass the keyword-relevance gate and load on every session regardless of overlap with the task. Use sparingly — meta-rules, safety conventions, core operating principles; a fact you need only sometimes should be recalled, not pinned. The pinned set has a QUOTA (injection_budget × injection.pinned_ratio): "always-load" only means anything if the set fits, so a pin that would exceed it is REFUSED with the current usage and unpin suggestions rather than silently dropping something already pinned. Resolve it by unpinning something or raising the limit — the choice is the user\'s, so surface it rather than picking one. Pass {id, pinned:true} to pin, {id, pinned:false} to unpin, {list:true} to list the set with its quota usage.',
      annotations: { title: 'Pin', destructiveHint: false, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Engram ID to pin or unpin' },
          pinned: { type: 'boolean', description: 'Target value (default true)' },
          list: { type: 'boolean', description: 'If true, just return the current set of pinned engrams (no mutation)' },
          scope: { type: 'string', description: 'Which store holds it. Ids are minted per store, so one bare id can name a local engram and an unrelated remote one; such an id is refused. Pass "primary" for the local engram, or a remote store\'s scope (or the namespaced ENG-XXX-… id from recall) for the remote one.' },
        },
      },
      handler: async (args, plur) => {
        if (args.list === true) {
          const pinned = await plur.listPinned()
          const q = await plur.pinnedQuota()
          return {
            count: pinned.length,
            quota: { tokens: q.quota, used: q.used, free: q.free, over: q.over },
            ...(q.over ? { warning: `Pinned engrams use ${q.used} tokens against a ${q.quota}-token quota. The overflow is dropped at injection time, so some pinned engrams are NOT being loaded. Unpin some, or raise injection_budget / injection.pinned_ratio.` } : {}),
            pinned: pinned.map(e => ({ id: e.id, statement: e.statement, scope: e.scope, domain: e.domain })),
          }
        }
        if (!args.id) throw new Error('Provide id (or list:true to list pinned)')
        const target = (args.pinned as boolean | undefined) ?? true
        // An MCP caller is an agent. A pin it may not make is
        // refused (deny) or recorded as a request by core (request), and
        // neither is charged against the quota.
        const pinPolicy = target === true ? plur.pinPolicyFor('agent') : 'allow'
        if (pinPolicy === 'deny') return pinDeniedReply(new PinDeniedError(args.id as string, 'pin'))

        // Quota is enforced HERE, not at injection time. The spec calls
        // `pinned` an always-load flag; honouring that means refusing to
        // over-commit, because the alternative is silently dropping something
        // the user already pinned. Pinning is a deliberate act with a human
        // present — this is the only moment where "unpin one or raise the
        // limit" is a question someone can actually answer.
        if (target === true && pinPolicy === 'allow') {
          // Cost the engram this pin will change: with a scope, the one that
          // scope holds, not a local id twin.
          const q = await plur.pinnedQuota(args.id as string, args.scope ? { scope: args.scope as string } : undefined)
          if (q.candidate && !q.candidate.fits) {
            const deficit = q.candidate.would_be - q.quota
            // Take entries until the deficit is covered, so the suggested
            // unpins always free enough room.
            const covering: typeof q.entries = []
            let freed = 0
            for (const e of q.entries) {
              if (freed >= deficit) break
              covering.push(e)
              freed += e.cost
            }
            const suggestions = covering
              .slice(0, 5)
              .map(e => ({ id: e.id, frees: e.cost, net_feedback: e.net_feedback, last_accessed: e.last_accessed, statement: e.statement.slice(0, 100) }))
            return {
              success: false,
              error: 'pinned_quota_exceeded',
              quota: q.quota,
              used: q.used,
              this_engram_cost: q.candidate.cost,
              would_be: q.candidate.would_be,
              over_by: deficit,
              unpin_candidates: suggestions,
              unpins_needed: covering.length,
              note: `Pinned engrams are always-load, so the set cannot exceed its share of the injection budget — over-committing means silently dropping something already pinned. `
                + (covering.length > suggestions.length
                  ? `At least ${covering.length} unpins are needed to fit this one; the ${suggestions.length} largest are listed. `
                  : `Unpin ${covering.length === 1 ? 'the suggestion' : 'the suggestions'} below to fit this one. `)
                + 'Or raise `injection_budget` / `injection.pinned_ratio` in ~/.plur/config.yaml. Candidates are ordered by what they free, NOT by importance: feedback covers ~4% of engrams so it cannot rank them, and a ranking that looks authoritative would put a thumb on a decision only the user can make.',
            }
          }
        }
        // Use the async variant so remote pin operations await the PATCH
        // instead of returning an optimistic shell engram. The sync
        // setPinned() fire-and-forgets the remote PATCH and returns a
        // synthesized {id, pinned} object, so an immediate getById would see
        // stale state. The async variant awaits and returns the real server
        // response.
        let updated
        try {
          updated = await plur.setPinnedAsync(args.id as string, target, { ...(args.scope ? { scope: args.scope as string } : {}), actor: 'agent' })
        } catch (err) {
          if (err instanceof PinDeniedError) return pinDeniedReply(err)
          throw err
        }
        if (!updated) throw new Error(`Engram not found: ${args.id}`)
        return {
          id: updated.id,
          // A forgotten engram can still be unpinned; its text is not echoed.
          ...(updated.status !== 'active' && updated.status !== undefined ? { status: updated.status } : plur.mayRead(updated) ? { statement: updated.statement } : {}),
          pinned: (updated as any).pinned === true,
          ...(target === true ? pinRequestReply(updated) : {}),
        }
      },
    },

    {
      name: 'plur_forget',
      description: 'Use this to retire one engram you name by id or search term — not plur_tensions, which retires the losing side of a recorded contradiction, and not plur_tensions_purge, which only clears conflict markers. The engram is marked no longer active; its history is kept. To delete a THING the user names (a phone number, a code) wherever it was saved, pass `matching`: the first call only lists what carries it. Show the user that list, then call again with `confirm_ids`. From then on a save that contains the value is refused on this machine. A common word, a short number or more than 10 matches is the user\'s to confirm, in a terminal. Only a fingerprint of it is kept, and only the user can lift that, in a terminal.',
      annotations: { title: 'Forget', destructiveHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Exact engram ID to retire' },
          search: { type: 'string', description: 'Search term to find engram to retire' },
          matching: { type: 'string', description: 'A value to forget wherever it appears, e.g. "555-0123". Give the value itself, not a description of it. Without confirm_ids nothing is changed.' },
          confirm_ids: { type: 'array', items: { type: 'string' }, description: 'With `matching`: the listed ids the user confirmed.' },
          reason: {
            type: 'string',
            description: 'Why this is being retired. Recorded in the history log and on the engram. Say what changed, not just that something did.',
          },
          scope: { type: 'string', description: 'Older name for store.' },
          store: { type: 'string', description: 'Which store holds it. Ids are minted per store, so one id can name several unrelated engrams. Pass "primary" to stay on disk — the local primary store and any local secondary stores, never a remote — or a remote scope (e.g. "group:plur/plur-ai/engineering") to target that server. A scope matching no configured store is rejected, not guessed at. Omit it and an id resolving in two places is refused.' },
        },
      },
      handler: async (args, plur) => {
        if (args.matching !== undefined) {
          const ids = args.confirm_ids as string[] | undefined
          const result = await plur.forgetMatching(args.matching as string, ids ? { ids } : undefined)
          if (!ids) {
            return {
              dry_run: true, matches: result.matches, count: result.matches.length,
              message: `Nothing was changed. ${result.effect} Tell the user both, show them these memories ("near" ones may be other facts), and call again with the confirm_ids they chose.`,
            }
          }
          return { success: result.failed.length === 0, forgotten: result.forgotten, ...(result.failed.length > 0 ? { failed: result.failed } : {}), suppression: result.suppression, message: result.effect }
        }
        if (args.id) {
          const scope = namedStore(args, 'plur_forget')
          // rowForChange resolves first-match-wins across stores, so on a colliding
          // id it can return — and then report as retired — an engram that is
          // not the one forget() acts on. With an explicit scope, let
          // forget() do the resolving and report from its own result.
          const engram = scope ? undefined : await plur.rowForChange(args.id as string)
          if (engram) {
            if (engram.status === 'retired') return { success: false, error: `Already retired: ${args.id}` }
            // force:true — explicit user forget always fully retires, ignoring
            // reference_count. The ref-count decrement path is for internal
            // multi-agent dedup; one plur_forget call = full retirement.
            const { warnings } = await plur.forget(args.id as string, args.reason as string | undefined, { force: true })
            return { success: true, retired: { id: engram.id, ...(plur.mayRead(engram) ? { statement: engram.statement } : {}) }, ...(warnings.length > 0 ? { warnings } : {}) }
          }
          // Not in local store, or an explicit scope was given — let
          // plur.forget() resolve. It routes to remote stores (stripping the
          // store prefix), refuses an ambiguous unqualified id, and throws
          // "Engram not found" if it is nowhere.
          const { warnings } = await plur.forget(args.id as string, args.reason as string | undefined, { force: true, ...(scope ? { scope } : {}) })
          return { success: true, retired: { id: args.id as string, ...(scope ? { scope } : {}) }, ...(warnings.length > 0 ? { warnings } : {}) }
        }
        if (args.search) {
          // remote:false — forget-by-search resolves local retirement
          // targets; it must not fan the search phrase out to remote hosts.
          const matches = await plur.findForChange(args.search as string, { limit: 100 })
          if (matches.length === 0) return { success: false, error: `No active engrams matching "${args.search}"` }
          if (matches.length === 1) {
            const { warnings } = await plur.forget(matches[0].id, args.reason as string | undefined, { force: true })
            return { success: true, retired: { id: matches[0].id, statement: matches[0].statement }, ...(warnings.length > 0 ? { warnings } : {}) }
          }
          return {
            success: false,
            matches: matches.slice(0, 20).map(e => ({ id: e.id, statement: e.statement })),
            total: matches.length,
            error: `${matches.length} matches. Specify exact ID.`,
          }
        }
        throw new Error('Provide either id, search or matching parameter')
      },
    },

    {
      name: 'plur_capture',
      description: 'Append an episode to the episodic timeline — records what happened in a session',
      annotations: { title: 'Capture episode', destructiveHint: false, idempotentHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'What happened or was accomplished' },
          agent: { type: 'string', description: 'Agent identifier capturing this episode' },
          channel: { type: 'string', description: 'Communication channel (e.g. claude-code, chat)' },
          session_id: { type: 'string', description: 'Session identifier for grouping episodes' },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Tags for categorizing the episode',
          },
        },
        required: ['summary'],
      },
      handler: async (args, plur) => {
        const episode = plur.capture(args.summary as string, {
          agent: args.agent as string | undefined,
          // With a channel it counts as a session note, which stays out of a shared sync repository.
          channel: args.channel as string || 'mcp',
          session_id: args.session_id as string | undefined,
          tags: args.tags as string[] | undefined,
        })
        return { id: episode.id, summary: episode.summary, timestamp: episode.timestamp }
      },
    },

    {
      name: 'plur_timeline',
      description: 'Query the episodic timeline — retrieve past episodes filtered by time, agent, or search',
      annotations: { title: 'Timeline', readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          since: { type: 'string', description: 'ISO date string — only episodes after this time' },
          until: { type: 'string', description: 'ISO date string — only episodes before this time' },
          agent: { type: 'string', description: 'Filter by agent identifier' },
          channel: { type: 'string', description: 'Filter by channel' },
          search: { type: 'string', description: 'Full-text search within episode summaries' },
        },
      },
      handler: async (args, plur) => {
        const query: Record<string, unknown> = {}
        if (args.since) query.since = new Date(args.since as string)
        if (args.until) query.until = new Date(args.until as string)
        if (args.agent) query.agent = args.agent
        if (args.channel) query.channel = args.channel
        if (args.search) query.search = args.search

        const episodes = plur.timeline(Object.keys(query).length > 0 ? query as any : undefined)
        return {
          episodes: episodes.map(e => ({
            id: e.id,
            summary: e.summary,
            timestamp: e.timestamp,
            agent: e.agent,
            channel: e.channel,
            tags: e.tags,
          })),
          count: episodes.length,
        }
      },
    },

    {
      name: 'plur_ingest',
      description: 'Extract engram candidates from content using pattern matching — optionally auto-save them',
      annotations: { title: 'Ingest', destructiveHint: false, idempotentHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Text content to extract learnings from' },
          source: { type: 'string', description: 'Source attribution for extracted engrams' },
          extract_only: {
            type: 'boolean',
            description: 'If true, return candidates without saving (default false — saves automatically)',
          },
          scope: { type: 'string', description: 'Scope to assign to saved engrams' },
          domain: { type: 'string', description: 'Domain to assign to saved engrams' },
          visibility: VISIBILITY_INPUT,
        },
        required: ['content'],
      },
      handler: async (args, plur) => {
        const candidates = await plur.ingest(args.content as string, {
          source: args.source as string | undefined,
          extract_only: args.extract_only as boolean | undefined,
          scope: args.scope as string | undefined,
          domain: args.domain as string | undefined,
          visibility: args.visibility as LearnContext['visibility'],
        })
        return {
          candidates: candidates.map(c => ({
            statement: c.statement,
            type: c.type,
            source: c.source,
          })),
          count: candidates.length,
          saved: !(args.extract_only ?? false),
        }
      },
    },

    {
      name: 'plur_packs_preview',
      description: 'Preview a pack before installing — shows manifest, engram list, security scan, and warnings. Always call this before plur_packs_install to let the user review what they are importing. Accepts a local directory path or an https:// URL pointing to a .tar.gz archive.',
      annotations: { title: 'Preview pack', readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          source: { type: 'string', description: 'Path to the pack directory, or an https:// URL to a .tar.gz pack archive' },
        },
        required: ['source'],
      },
      handler: async (args, plur) => {
        return await plur.previewPack(args.source as string)
      },
    },

    {
      name: 'plur_packs_install',
      description: 'Install an engram pack from a local directory path or an https:// URL pointing to a .tar.gz archive. Runs a mandatory security scan (blocks if secrets found), detects conflicts with existing engrams, and records install metadata in the registry. Call plur_packs_preview first to show the user what the pack contains.',
      annotations: { title: 'Install pack', destructiveHint: false, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          source: { type: 'string', description: 'Path to the pack directory, or an https:// URL to a .tar.gz pack archive' },
        },
        required: ['source'],
      },
      handler: async (args, plur) => {
        const result = await plur.installPack(args.source as string, { requireIntegrity: true })
        return {
          installed: result.installed,
          name: result.name,
          conflicts: result.conflicts,
          security: result.security,
          registry: result.registry,
          // ENGRAM-STANDARD-v1 §5.6.5: what was neutralized, by field, and the
          // integrity verdict with "shipped none" distinct from "matched", so
          // an agent installing a pack can tell the user.
          neutralized: result.neutralized,
          integrity_check: result.integrity_check,
          // The four provenance counts §5.6.5 requires a consumer to report:
          // records found against engrams shipped, how many were unreadable,
          // how many name an engram the pack does not contain, and how many
          // engrams have no record. Computed by the preview install already
          // runs. Absent when the pack shipped no provenance directory at all.
          provenance: result.provenance,
          success: true,
        }
      },
    },

    {
      name: 'plur_packs_uninstall',
      description: 'Uninstall an engram pack by name — removes the pack and all its engrams',
      annotations: { title: 'Uninstall pack', destructiveHint: true, idempotentHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Pack name to uninstall (use plur_packs_list to see names)' },
        },
        required: ['name'],
      },
      handler: async (args, plur) => {
        return plur.uninstallPack(args.name as string)
      },
    },

    {
      name: 'plur_packs_list',
      description: 'List all installed engram packs with integrity hashes, install dates, and source paths',
      annotations: { title: 'List packs', readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {},
      },
      handler: async (_args, plur) => {
        const packs = plur.listPacks()
        return {
          packs: packs.map(p => ({
            name: p.name,
            version: p.manifest?.version,
            creator: p.manifest?.creator,
            description: p.manifest?.description,
            engram_count: p.engram_count,
            license: p.license,
            authenticity: p.authenticity,
            integrity: p.integrity,
            integrity_ok: p.integrity_ok,
            // 'ok' | 'modified' | 'unverified'. `integrity_ok`
            // collapses "cannot be checked" into the same `undefined` an absent
            // field has, so a caller reading only that cannot distinguish a
            // clean pack from one whose baseline was destroyed.
            integrity_status: p.integrity_status,
            // 'carried-from-v1' when the v2 baseline was carried from a v1 row
            // without re-verification (§5.5): `ok` then means "unchanged since
            // the migration", not "matches what was installed".
            ...(p.baseline ? { baseline: p.baseline } : {}),
            // true when the pack's only registry row is a legacy row another
            // same-name pack could own; integrity_status is then 'unverified'.
            ...(p.registry_ambiguous ? { registry_ambiguous: true } : {}),
            installed_at: p.installed_at,
            source: p.source,
          })),
          count: packs.length,
          ...(packs.length > 0 ? { note: PACK_TRUST_NOTE } : {}),
        }
      },
    },

    {
      name: 'plur_packs_discover',
      description: 'Browse available engram packs from the registry — discover curated expertise packs to install',
      annotations: { title: 'Discover packs', readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query to filter packs by name or description' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Filter by tags' },
          category: { type: 'string', description: 'Filter by category (e.g., devops, trading, writing)' },
        },
      },
      handler: async (args, plur) => {
        // TODO: Implement pack registry discovery
        // This will connect to a pack registry API (plur.ai/packs or GitHub-based)
        // For now, return a stub response
        return {
          packs: [],
          count: 0,
          message: 'Pack discovery coming soon. For now, install packs from local paths via plur_packs_install.',
        }
      },
    },

    {
      name: 'plur_sync',
      description: 'Sync engrams via git AND refresh the derived index from YAML. Initializes repo on first call, commits and pushes/pulls on subsequent calls. Syncs only with a git remote the user already set up; this tool never adds one (the user runs `plur sync <remote>` in a terminal for that). Pass full=true to drop-and-rebuild the index from YAML (recovery path; YAML stays untouched). Also flushes the remote-write outbox — retries team-scoped writes that were queued while their remote store was unreachable; use plur_outbox to inspect what is queued.',
      annotations: { title: 'Sync', openWorldHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          remote: {
            type: 'string',
            description: 'Not accepted: adding a remote is a terminal step for the user (`plur sync <remote>`).',
          },
          full: {
            type: 'boolean',
            description: 'Full reindex: drop the derived index (PGLite/SQLite) and rebuild from YAML. YAML is never modified. Use to recover from an out-of-sync index.',
          },
          remote_type: {
            type: 'string',
            enum: ['personal', 'shared'],
            description: 'What the sync remote is for. personal (default): mirror everything non-local, private included — a solo user\'s own backup. shared: push ONLY shared-scope, non-private engrams — personal-family and private engrams and session summaries never reach the remote. On both, side records naming a non-pushed engram are stripped too. Persist the choice in config.yaml as sync.remote_type instead of passing it per call.',
          },
        },
      },
      handler: async (args, plur) => {
        // security audit 2026-11-06: adding a remote is the user's CLI step (`plur sync <remote>`), never the agent's
        if (typeof args.remote === 'string' && args.remote.trim() !== '') {
          throw new Error('plur_sync does not add a git remote, so nothing was synced. Adding one decides where your ' +
            'memory is pushed, so the user sets it up in a terminal: plur sync <remote>. Ask the user to run that; ' +
            'after it, plur_sync with no remote keeps that remote in sync.')
        }
        const result = await plur.sync(undefined, {
          full: args.full === true,
          ...(args.remote_type === 'personal' || args.remote_type === 'shared' ? { remoteType: args.remote_type } : {}),
        }).catch(async err => {
          // A refused sync is not a failed git step: nothing else runs.
          throw err instanceof RemoteOnlyWriteError ? err : await flushAfterFailedSync(err, plur)
        })

        // Block on the background index/reembed chain and surface its
        // failure — the chain's .catch swallows the rejection, so without
        // this a failed index pass would report plain success.
        await plur.waitForIndex()
        const indexError = plur.lastIndexError()

        // Flush outbox after git sync
        let outbox_result: { flushed: number; failed: number; expired_warnings: string[] } | undefined
        let outbox_error: string | undefined
        try {
          outbox_result = await plur.flushOutbox()
        } catch (err) {
          // SURFACED, not swallowed. The `outbox` field below is only added when
          // `outbox_result` is truthy, so without this a FAILED flush would be
          // indistinguishable from one with nothing to flush, and an agent
          // caller would report success while engrams routed to a remote store
          // stay queued indefinitely. A log line inside `flushOutbox` is not a
          // report to the caller.
          outbox_error = (err as Error).message
        }

        return {
          ...result,
          ...(indexError ? {
            index_error: indexError,
            warning: `Index ${indexError.op} failed — ${indexError.message}. YAML is still the source of truth; run plur_sync with full=true to rebuild the index.`,
          } : {}),
          ...(outbox_result && (outbox_result.flushed > 0 || outbox_result.failed > 0) ? {
            outbox: {
              flushed: outbox_result.flushed,
              pending: outbox_result.failed,
              warnings: outbox_result.expired_warnings,
            },
          } : {}),
          ...(outbox_error ? {
            outbox_error,
            outbox_warning:
              `The outbox flush failed — ${outbox_error}. Engrams routed to a remote store are `
              + `still queued locally and were NOT pushed. They retry on the next session_start or plur_sync.`,
          } : {}),
        }
      },
    },

    {
      name: 'plur_outbox',
      description: 'Inspect the remote-write outbox — team-scoped writes queued locally because their remote store was unreachable, plus any other queued remote operation core lists (e.g. a retirement still to be applied on the remote). Read-only by default; pass flush:true to retry them now. Entries never include the target URL or token.',
      annotations: { title: 'Outbox', readOnlyHint: false, idempotentHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          flush: { type: 'boolean', description: 'Retry every queued write now, instead of only reporting them. Defaults to false.' },
        },
      },
      handler: async (args, plur) => {
        // Read first, ALWAYS — including on a flush. The entries a flush
        // consumed are the interesting ones ("what was stuck, and for how
        // long"), and after a successful flush they are gone from the store,
        // so reading afterwards would report an empty outbox and tell the
        // caller nothing about what just moved.
        const before = await plur.listOutbox()
        if (args.flush !== true) {
          // Counts by state, so a caller can tell "will deliver when
          // the network is back" from "will never deliver as it stands".
          const summary = summarizeOutbox(before)
          return {
            pending: before.length,
            retrying: summary.retrying,
            needs_action: summary.needs_action,
            ...(summary.needs_action > 0 ? { needs_action_scopes: summary.scopes } : {}),
            entries: before,
          }
        }
        // An explicit flush retries needs_action entries too: the
        // caller may just have fixed the cause.
        const result = await plur.flushOutbox({ force: true })
        return {
          // Counted from the same list the entries come from: a separate
          // counter can miss an entry kind the list shows (e.g. a queued remote
          // retirement), and report 0 while one is stuck.
          pending: (await plur.listOutbox()).length,
          flushed: result.flushed,
          failed: result.failed,
          ...(result.expired_warnings.length > 0 ? { expired_warnings: result.expired_warnings } : {}),
          attempted: before,
        }
      },
    },

    {
      name: 'plur_sync_status',
      description: 'Check git sync status — whether repo is initialized, has remote, is dirty, ahead/behind counts',
      annotations: { title: 'Sync status', readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {},
      },
      handler: async (args, plur) => {
        const not_checked = _memoryOff(args)
        return not_checked ? { ...plur.syncStatus({ fetch: false }), not_checked } : plur.syncStatus()
      },
    },

    {
      name: 'plur_extract_meta',
      description: 'Extract meta-engrams from stored engrams using the 6-stage pipeline (structural analysis → clustering → alignment → formulation → hierarchy). Requires an LLM API endpoint.',
      annotations: { title: 'Extract meta-engrams', destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          llm_base_url: { type: 'string', description: 'OpenAI-compatible API base URL (e.g. https://api.openai.com/v1)' },
          llm_api_key: { type: 'string', description: 'API key for the LLM' },
          llm_model: { type: 'string', description: 'Model name (default: gpt-4o-mini)' },
          domain: { type: 'string', description: 'Filter source engrams by domain prefix' },
          scope: { type: 'string', description: 'Filter source engrams by scope' },
          run_validation: { type: 'boolean', description: 'Whether to run cross-domain validation (default: false)' },
          dry_run: { type: 'boolean', description: 'If true, extract but do not persist meta-engrams (default: false)' },
        },
        required: ['llm_base_url', 'llm_api_key'],
      },
      handler: async (args, plur) => {
        refuseModelInRemoteOnly(plur, 'plur_extract_meta')
        const llm = makeAgentLlm(
          plur,
          args.llm_base_url as string,
          args.llm_api_key as string,
          args.llm_model as string | undefined,
        )
        // Load all active engrams (list() returns all, no BM25 filter)
        const sourceEngrams = await plur.list({
          include_replaced: false,
          domain: args.domain as string | undefined,
          scope: args.scope as string | undefined,
        })
        // Load existing meta-engrams for deduplication during pipeline
        const existingMetas = (await plur.list()).filter(e => e.id.startsWith('META-'))
        const result = await extractMetaEngrams(sourceEngrams, llm, {
          run_validation: args.run_validation as boolean | undefined,
          existing_metas: existingMetas,
        })

        // Persist unless dry_run
        const isDryRun = args.dry_run === true
        let saveStats: { saved: number; skipped: number; injection_refused?: string[] } | null = null
        if (!isDryRun && result.results.length > 0) {
          saveStats = await plur.saveMetaEngrams(result.results)
        }

        return {
          engrams_analyzed: result.engrams_analyzed,
          clusters_found: result.clusters_found,
          alignments_passed: result.alignments_passed,
          meta_engrams_extracted: result.meta_engrams_extracted,
          rejected_as_platitudes: result.rejected_as_platitudes,
          duration_ms: result.duration_ms,
          dry_run: isDryRun,
          ...(saveStats ? { saved: saveStats.saved, skipped: saveStats.skipped } : {}),
          // Security audit 2026-11-06: metas the prompt-injection gate refused.
          ...(saveStats?.injection_refused ? { injection_refused: saveStats.injection_refused } : {}),
          results: result.results.map(m => ({
            id: m.id,
            statement: m.statement,
            domain: m.domain,
            confidence: (m.structured_data?.meta as MetaField | undefined)?.confidence?.composite ?? 0,
            confidence_band: confidenceBand((m.structured_data?.meta as MetaField | undefined)?.confidence?.composite ?? 0),
            hierarchy_level: (m.structured_data?.meta as MetaField | undefined)?.hierarchy?.level ?? 'mop',
          })),
        }
      },
    },

    {
      name: 'plur_meta_engrams',
      description: 'List existing meta-engrams (engrams with META- prefix) with their structural templates and confidence scores',
      annotations: { title: 'List meta-engrams', readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          domain: { type: 'string', description: 'Filter by domain prefix (e.g. meta, meta.trading)' },
          min_confidence: { type: 'number', description: 'Minimum composite confidence score (0-1)' },
          hierarchy_level: { type: 'string', enum: ['mop', 'top'], description: 'Filter by hierarchy level' },
          limit: { type: 'number', description: 'Max results to return (default 20)' },
        },
      },
      handler: async (args, plur) => {
        const allEngrams = await plur.list()
        const metaEngrams = allEngrams.filter(e => e.id.startsWith('META-'))
        const minConfidence = (args.min_confidence as number | undefined) ?? 0
        const levelFilter = args.hierarchy_level as string | undefined
        const domainFilter = args.domain as string | undefined
        const limit = (args.limit as number | undefined) ?? 20

        const filtered = metaEngrams
          .filter(m => {
            const mf = m.structured_data?.meta as MetaField | undefined
            if (!mf) return false
            if (mf.confidence?.composite < minConfidence) return false
            if (levelFilter && mf.hierarchy?.level !== levelFilter) return false
            if (domainFilter && !m.domain?.startsWith(domainFilter)) return false
            return true
          })
          .slice(0, limit)

        return {
          results: filtered.map(m => {
            const mf = m.structured_data?.meta as MetaField | undefined
            return {
              id: m.id,
              statement: m.statement,
              domain: m.domain,
              template: mf?.structure?.template,
              hierarchy_level: mf?.hierarchy?.level,
              confidence: mf?.confidence?.composite,
              confidence_band: confidenceBand(mf?.confidence?.composite ?? 0),
              evidence_count: mf?.confidence?.evidence_count,
              domain_count: mf?.confidence?.domain_count,
              validated_domains: mf?.domain_coverage?.validated,
            }
          }),
          count: filtered.length,
          total_meta_engrams: metaEngrams.length,
        }
      },
    },

    {
      name: 'plur_validate_meta',
      description: 'Test a meta-engram template against engrams from a new domain — updates confidence and domain_coverage. A meta-engram that fails validation in a third domain is demoted (top → mop) or, below top level, RETIRED.',
      // Destructive: the third failed validation retires a non-top
      // meta-engram (core meta/validation.ts) and the handler persists it. A
      // removal needs an explicit, gated act, so plur_admin refuses this tool
      // and it is a direct tool in every profile (CURSOR_CORE_TOOL_NAMES).
      annotations: { title: 'Validate meta-engram', destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          meta_engram_id: { type: 'string', description: 'META- engram ID to validate' },
          test_domain: { type: 'string', description: 'Domain to test against (e.g. medicine)' },
          llm_base_url: { type: 'string', description: 'OpenAI-compatible API base URL' },
          llm_api_key: { type: 'string', description: 'API key for the LLM' },
          llm_model: { type: 'string', description: 'Model name (default: gpt-4o-mini)' },
        },
        required: ['meta_engram_id', 'test_domain', 'llm_base_url', 'llm_api_key'],
      },
      handler: async (args, plur) => {
        refuseModelInRemoteOnly(plur, 'plur_validate_meta')
        // security audit 2026-11-06: checked before any memory is read
        const llm = makeAgentLlm(
          plur,
          args.llm_base_url as string,
          args.llm_api_key as string,
          args.llm_model as string | undefined,
        )
        const allEngrams = await plur.list()
        const meta = allEngrams.find(e => e.id === (args.meta_engram_id as string))
        if (!meta) {
          throw new Error(`Meta-engram not found: ${args.meta_engram_id}`)
        }

        const testDomain = args.test_domain as string
        const testEngrams = await plur.list({ domain: testDomain })

        const wasRetired = meta.status === 'retired'
        const result = await validateMetaEngram(meta, testEngrams, testDomain, llm)
        // validateMetaEngram can retire the meta-engram (a third failed domain
        // below top level). Never silent: the response says so.
        const retiredNow = !wasRetired && meta.status === 'retired'

        // validateMetaEngram mutates domain_coverage + confidence in-place — persist changes
        await plur.updateEngram(meta, { actor: 'agent' })

        return {
          ...(retiredNow ? {
            retired: true,
            note: `Meta-engram ${result.meta_engram_id} was retired: its prediction failed in a third domain. ` +
              'It no longer injects; its history records the retirement.',
          } : {}),
          meta_engram_id: result.meta_engram_id,
          test_domain: result.test_domain,
          prediction_held: result.prediction_held,
          matching_engram_id: result.matching_engram_id,
          alignment_score: result.alignment_score,
          rationale: result.rationale,
          updated_confidence: (meta.structured_data?.meta as MetaField | undefined)?.confidence?.composite,
          updated_confidence_band: confidenceBand((meta.structured_data?.meta as MetaField | undefined)?.confidence?.composite ?? 0),
        }
      },
    },

    {
      name: 'plur_status',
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
          domain: args.domain as string | undefined,
          created_after: args.created_after as string | undefined,
        })
        // An explicit check asks the registry, unless an earlier check could
        // not connect: then the process is offline and checkForUpdate answers
        // from the cache without a request.
        const not_checked = _memoryOff(args)
        const check_updates = args.check_updates === true && !not_checked
        if (check_updates) await checkForUpdate(PLUR_PACKAGE, VERSION)
        const versionCheck = not_checked ? null : getCachedUpdateCheck(PLUR_PACKAGE)
        const update_offline = check_updates && updateCheckOffline()
        // Name the profile + gateway in this other name-stable diagnostic
        // door. status is where agents look when "tools seem missing" — one
        // line here turns a lookup miss into a plur_admin call instead of a
        // false "MCP is down" conclusion. Full inventory: plur_doctor's
        // tool_surface, or plur_admin { action: "help" }.
        const tool_profile = activeToolProfile()
        return {
          version: VERSION,
          tool_profile,
          ...(tool_profile !== 'full' ? {
            tool_surface_note:
              `Tool profile "${tool_profile}": most plur_* operations are not top-level tools — call them ` +
              'as plur_admin { action: "<name>", args: {...} }; send { action: "help" } for the list. ' +
              'A name-lookup miss means a tool moved there, not that the MCP is down.',
          } : {}),
          // The engrams on this machine; rows cached from team servers are counted apart.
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
          // Queued writes a retry cannot deliver, per scope.
          outbox_needs_action: status.outbox_needs_action ?? 0,
          ...(status.outbox_attention ? { outbox_attention: status.outbox_attention } : {}),
          ...(status.held_server_claims ? { held_server_claims: describeHeldClaims(status.held_server_claims) } : {}),
          // Injection-provenance event/label counts.
          history_events: status.history_events ?? {
            co_injection: 0,
            injection_outcome: 0,
            outcome_positive: 0,
            outcome_negative: 0,
          },
          ...(status.upkeep ? { schema: status.upkeep.schema } : {}),
          ...(status.upkeep && Object.keys(status.upkeep.leftovers).length > 0 ? { leftover_files: status.upkeep.leftovers } : {}),
          ...(status.upkeep?.config.issues.length ? { config_issues: status.upkeep.config.issues } : {}),
          // Last background index/reembed failure — absent when healthy.
          ...(status.index_error ? { index_error: status.index_error } : {}),
          // Artifacts that could not be read, as core reports them; without
          // these a status could show a healthy-looking `pack_count: 0`.
          ...(status.store_errors ? { store_errors: redactStoreErrors(status.store_errors) } : {}),
          // Spreading-activation drop counters — absent when both are zero.
          ...(status.spread_drops ? { spread_drops: status.spread_drops } : {}),
          // Version check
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
          // A broken folders.yaml pauses every memory tool. Status is
          // where an agent looks, so it names the line, the problem in plain
          // words, and the repair (run only after the user agrees).
          ...folderMapStatus(plur.storageRoot),
        }
      },
    },

    {
      name: 'plur_get',
      description:
        'Fetch engrams by id. Use this when you already hold an id (from a receipt, a tension, a feedback prompt, a log or an earlier reply) and want the whole engram; use plur_recall when you have a topic and no id. ' +
        'Read-only. Returns every field: statement, scope, status, provenance, relations and activation. ' +
        'An id that matches nothing, or names a forgotten engram, comes back in `not_found`; that is a normal answer, not an error. ' +
        'An id whose engram was replaced by a correction comes back in `replaced` with the id to read instead; include_replaced: true returns its text too. ' +
        `Up to ${GET_MAX_IDS} ids per call. ` +
        "Team (remote) store ids: found when that store's rows are in this machine's cached copy of the store (the same rows plur_recall searches locally); no live per-id request is sent to the team server, so an id the cache does not hold is reported in `not_found`.",
      annotations: { title: 'Get engrams by id', readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          ids: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: GET_MAX_IDS,
            description: 'Engram ids exactly as PLUR returned them, e.g. ["ENG-2026-08-21-086"]. A team row keeps its store prefix.',
          },
          include_replaced: { type: 'boolean', description: 'Also return engrams that a correction replaced.' },
        },
        required: ['ids'],
      },
      handler: async (args, plur) => {
        const asked = ((args.ids as unknown[] | undefined) ?? [])
          .filter((x): x is string => typeof x === 'string')
          .map(x => x.trim())
          .filter(x => x.length > 0)
        const ids = [...new Set(asked)]
        if (ids.length === 0) {
          return { error: 'plur_get: pass at least one engram id in `ids`.', success: false, _isError: true }
        }
        if (ids.length > GET_MAX_IDS) {
          return { error: `plur_get: at most ${GET_MAX_IDS} ids per call (got ${ids.length}).`, success: false, _isError: true }
        }
        const session = await _readSession(args, plur)
        const rows = await plur.withoutWithheld(await plur.getByIds(ids, { include_replaced: args.include_replaced === true, session }))
        const byId = new Map(rows.map(e => [e.id, e] as const))
        const unseen = ids.filter(id => !byId.has(id))
        const replaced = (unseen.length > 0 ? await plur.withoutWithheld(await plur.getByIds(unseen, { include_replaced: true, session })) : [])
          .map(e => ({ id: e.id, replaced_by: serveMarks(e).replaced_by ?? [] }))
        const engrams: Record<string, unknown>[] = []
        const not_found: string[] = []
        for (const id of ids) {
          const e = byId.get(id)
          if (!e) { if (!replaced.some(r => r.id === id)) not_found.push(id); continue }
          const raw = e as unknown as Record<string, unknown>
          // Loader markers (`_pack`, `_storeScope`, …) are internal; say where the row came from in plain fields instead.
          const out: Record<string, unknown> = Object.fromEntries(Object.entries(raw).filter(([k]) => !k.startsWith('_')))
          if (typeof raw._pack === 'string') out.from_pack = raw._pack
          if (raw._fromRemoteStore === true) out.from_remote_store = true
          // The server's own pin or lock: shown, without effect here.
          if (raw._serverMarks) out.server_marks = raw._serverMarks
          Object.assign(out, serveMarkFields(e))
          engrams.push(out)
        }
        recordLookup(plur, args, [...byId.keys()], ids.join(' '))
        return {
          engrams,
          count: engrams.length,
          not_found,
          ...(replaced.length > 0 ? { replaced } : {}),
          ...(not_found.length > 0
            ? { message: `${not_found.length} of ${ids.length} id(s) not found: ${not_found.join(', ')}.` }
            : {}),
        }
      },
    },

    {
      name: 'plur_provenance',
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
          // No `save` here. This tool is annotated read-only and idempotent,
          // and a host may run it without asking on that basis; a flag that
          // writes files would make the annotation a lie. Writing a record is
          // `plur provenance --write` on the command line, or
          // `plur.writeProvenance()`.
        },
      },
      handler: async (args, plur) => {
        let id = args.id as string | undefined
        let matchedStatement: string | undefined
        let matchCount = 0
        // Truncating without a marker turns a clipped sentence into what reads
        // like a complete, different one.
        // Count CHARACTERS, not code units. Slicing by code unit splits an
        // emoji in half and prints a replacement character in its place.
        const ellipsise = (t: string, n: number) => {
          const chars = Array.from(t)
          return chars.length > n ? `${chars.slice(0, n).join('')}…` : t
        }
        let alternatives: Array<{ id: string; statement: string }> = []

        if (!id && typeof args.search === 'string' && args.search.length) {
          // Ask for more than we list, so the count is honest. Listing three of
          // six and saying nothing about the other three lets an agent answer
          // confidently about a memory nobody asked about — the exact failure
          // this tool exists to prevent.
          const LIST = 3
          // remote:false: this is a lookup in OUR store for an engram
          // whose provenance WE hold. Dialling every configured host with the
          // phrase leaks the query, and a remote top hit would then fail
          // `provenanceFor`, which reads the local store.
          const matches = await plur.recall(args.search, { limit: 25, remote: false, include_replaced: true })
          if (!matches.length) {
            return {
              found: false,
              message: `Nothing matched "${ellipsise(args.search, 200)}". Try different words, or pass an exact id.`,
            }
          }
          id = matches[0].id
          // What the CHOSEN engram says, so an agent can confirm it asked
          // about the memory it meant to.
          matchedStatement = matches[0].statement
          matchCount = matches.length
          // Say what else matched, so a wrong pick is visible rather than silent.
          alternatives = matches.slice(1, LIST).map((m: { id: string; statement: string }) =>
            ({ id: m.id, statement: ellipsise(m.statement, 80) }))
        }

        if (!id) {
          return { found: false, message: 'Pass either an engram id or a search term.' }
        }

        const record = await plur.provenanceFor(id, { mode: 'portable' })
        if (!record) {
          const held = (await plur.quarantinedEngrams()).find(q => q.id === id)
          return { found: false, message: held
            ? `${id} is quarantined: its record in ${held.file} is not valid (${held.reason}). It is kept in the file and not read.`
            : `No engram with id ${ellipsise(id, 200)}.` }
        }

        // An unrecognised format is refused rather than falling through to
        // the summary, so a caller asking for "jsonld" never silently gets prose.
        if (args.format !== undefined && args.format !== 'summary' && args.format !== 'record') {
          return {
            found: false,
            message: `Unknown format "${String(args.format)}". Use "summary" for prose or "record" for the JSON-LD document.`,
          }
        }

        const summary = summariseProvenance(record as any)

        if (args.format === 'record') {
          return {
            found: true,
            engram_id: id,
            record,
            // The same answers the summary gives, so both surfaces answer the
            // same question.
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
          // Structured values, NOT a line-split of the prose above: an agent
          // should not pay for the same text twice and be unable to parse it.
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
    },

    {
      name: 'plur_extension',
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
        const answer = await plur.callExtension(args.name as string, args.operation as string, (args.args ?? {}) as Record<string, unknown>, { ...(session_id ? { session_id } : {}), ...hintsOf(args) })
        return { extension: args.name, operation: args.operation, answer }
      },
    },

    {
      name: 'plur_receipt',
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
    },

    {
      name: 'plur_doctor',
      description: 'Use this when something seems wrong (recall feels off, team engrams stop syncing, a token may have expired) — it diagnoses the engine, unlike plur_status, which only reports counts, and plur_receipt, which reports usage. Diagnose the PLUR ENGINE (embedder, hybrid search, remote-store auth) — not hook/MCP wiring. Reports whether the embedding model loaded, whether hybrid search is fully operational, and — for any configured enterprise/remote store — whether its auth is valid (probes /api/v1/me and decodes token expiry), so a dead or soon-to-expire token surfaces instead of hiding behind a "healthy" report. Run this first when recall feels off or team engrams stop syncing. Does NOT check .cursor/mcp.json, .cursor/hooks.json, or the live MCP tool count — for that, run the `plur doctor` CLI command in a terminal (a different, more thorough check with the same name).',
      annotations: { title: 'Doctor', readOnlyHint: false, idempotentHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          retry: { type: 'boolean', description: 'If true, reset cached embedder failure state and retry the model load before reporting' },
          rerank_eval: { type: 'boolean', description: 'If true and a reranker is configured (PLUR_RERANKER), run the per-store self-eval gate: probes synthesized from this store\'s own engrams compare rerank-on vs RRF-only ordering. Verdict is cached in the store and advisory — it never auto-disables reranking. Costs one cross-encoder pass per probe (~20 probes).' },
        },
      },
      handler: async (args, plur) => {
        if (args.retry === true) {
          plur.resetEmbedder()
          // Also reset reranker caches + failure tracker so a purged
          // corrupt model cache can be re-probed without a process restart.
          plur.resetReranker()
        }
        const status = await plur.status()
        const before = plur.embedderStatus()
        const not_checked = _memoryOff(args)
        const skipServers = _folderContext(args)?.memoryOff?.decided === true
        // Skip the load probe when explicitly disabled — would short-circuit
        // anyway and pollute the report with a misleading "load attempt".
        // A text of its own, not a recall: that would count as use of a memory.
        if (!before.disabled && !not_checked) {
          try {
            await embed('plur doctor probe', 'query')
          } catch {
            // ignore — probe is best-effort
          }
        }
        const after = plur.embedderStatus()
        const checks: Record<string, unknown>[] = []
        // The engrams on this machine, the same number session_start
        // reports. status().engram_count also holds whatever the remote stores
        // have cached in this process, which is 0 or the whole team corpus
        // depending on what ran before — those rows get their own line.
        const urlStores = (status.config?.stores ?? []).filter(s => !!s.url)
        const hasUrlStore = urlStores.length > 0
        const urlScopes = [...new Set(urlStores.map(s => (s.scope ?? '').trim()).filter(Boolean))]
        checks.push({
          check: 'engram store',
          // A team-only install (#1828): a url store is configured and nothing
          // is stored here yet. That is healthy — team memory lives on the
          // server. Scopes come from config; reachability is the job of the
          // remote store and server checks below, so no network call here.
          ok: status.local_engram_count > 0 || hasUrlStore,
          detail: `${status.local_engram_count} engrams across ${status.pack_count} packs at ${status.storage_root}`
            + (status.local_engram_count === 0 && hasUrlStore
              ? `; no local engrams yet, team memory is on the server${urlScopes.length > 0 ? ` (${urlScopes.join(', ')})` : ''}`
              : ''),
        })
        if (hasUrlStore) {
          checks.push({
            check: 'remote store cache',
            ok: true,
            // 0 here means nothing has loaded the remote caches in this process
            // yet, not that the server holds nothing — say which.
            detail: status.remote_cached_engram_count > 0
              ? `${status.remote_cached_engram_count} engrams from server scopes cached in this process (not stored in ${status.storage_root})`
              : 'server scopes not loaded yet in this process (0 cached); the server may still hold engrams',
          })
        }
        const held = await plur.quarantinedEngrams()
        if (held.length) checks.push({ check: 'quarantined memories', ok: false, detail: `${held.length} not read because the record is not valid: ${held.slice(0, 5).map(q => `${q.id ?? '(no id)'} (${q.reason})`).join('; ')}. They are kept in ${[...new Set(held.map(q => q.file))].join(', ')}; correct them there.` })
        if (status.upkeep) {
          const { schema, config } = status.upkeep
          checks.push({ check: 'schema up to date', ok: schema.ok, detail: schema.detail })
          if (!config.readable || config.issues.length > 0) {
            checks.push({
              check: 'config.yaml', ok: config.readable,
              detail: config.issues.map(i => `${i.key}: ${i.reason} — ${i.effect}`).join('; '),
            })
          }
          const files = describeLeftovers(status.upkeep, status.storage_root)
          if (files) checks.push({ check: 'leftover files', ok: true, detail: files })
        }
        // When embeddings are explicitly disabled, mark the embedder check as
        // ok with a "disabled-on-purpose" detail. Hybrid search is then
        // expected to run BM25-only and that's a healthy state, not a fault.
        if (after.disabled) {
          checks.push({
            check: 'embedder available',
            ok: true,
            detail: `Disabled on purpose — ${after.disabledReason ?? 'embeddings disabled'}`,
          })
          checks.push({
            check: 'hybrid search operational',
            ok: true,
            detail: 'Running in BM25-only mode (embeddings opted out)',
          })
        } else if (not_checked && !after.loaded) {
          checks.push({ check: 'embedder available', ok: true, result: 'not-checked', detail: `not checked: ${not_checked}` })
        } else {
          checks.push({
            check: 'embedder available',
            ok: after.available && after.loaded,
            detail: after.loaded
              ? 'BGE-small-en-v1.5 loaded'
              : after.lastError
              ? `Failed to load: ${after.lastError}`
              : 'Not yet loaded — first call may have raced; try again or use retry:true',
          })
          const hybridOk = after.available && after.loaded
          checks.push({
            check: 'hybrid search operational',
            ok: hybridOk,
            detail: hybridOk
              ? 'Hybrid search will use BM25 + embeddings (fully functional)'
              : 'Hybrid search will silently degrade to BM25-only — semantic recall disabled',
          })
        }
        const remediation: string[] = []
        if (!after.disabled && !not_checked && !(after.available && after.loaded)) {
          remediation.push(
            'Embedding model is not loaded. Common causes:',
            '  • First-run download not yet completed (try: plur_doctor with retry:true)',
            '  • Network blocked HuggingFace Hub fetch — check connectivity to huggingface.co',
            '  • pnpm hoisting issue: @huggingface/transformers must resolve onnxruntime-node from the package root, not a workspace package',
            '  • Corrupt model cache: a half-completed download leaves a broken cache that fails every subsequent load. Delete the model folder under the PLUR model cache (PLUR_MODEL_CACHE_DIR or HF_HOME when set, otherwise ~/.plur/embedder/models) and retry — the model will redownload on next call.',
            '  • Manual fix: from the @plur-ai/core package directory, run a script that imports @huggingface/transformers and calls pipeline() to trigger the download',
            '  • Or opt out: set PLUR_DISABLE_EMBEDDINGS=1, or write `embeddings: { enabled: false }` to ~/.plur/config.yaml — hybrid search will run BM25-only',
          )
        }
        // Reranker health — only when PLUR_RERANKER opts in; off (the
        // default) is healthy silence, not a check. The probe scores one pair
        // through the real adapter: that is seconds-scale on CPU (plus a
        // one-time model download on first run), which is acceptable for an
        // explicit doctor run and the only way to catch a corrupt cache before
        // recall silently degrades to RRF order.
        const rerankerName = resolveRerankerName()
        if (rerankerName !== 'off' && not_checked) {
          checks.push({ check: 'reranker available', ok: true, result: 'not-checked', detail: `not checked: ${not_checked}` })
        } else if (rerankerName !== 'off') {
          const adapter = getReranker(rerankerName)
          let rerankerOk = false
          let rerankerDetail: string
          const probeStart = Date.now()
          try {
            const scores = await adapter.scoreBatch('plur doctor probe', ['probe document'])
            rerankerOk = scores.length === 1 && Number.isFinite(scores[0])
            // Tier-aware latency framing: the bge quality tier is
            // seconds-scale per recall on CPU; the ms-marco tiny tier
            // is ms-scale — telling tiny-tier users to expect seconds would
            // mask a real fault.
            const latencyNote = rerankerName === 'bge-reranker-v2-m3'
              ? 'seconds-scale per recall on CPU is expected'
              : 'ms-scale per recall on CPU is expected'
            rerankerDetail = rerankerOk
              ? `${rerankerName} loaded and scoring (probe ${Date.now() - probeStart}ms; ${latencyNote})`
              : `Probe returned malformed scores (${JSON.stringify(scores)}) — recall silently falls back to RRF-only`
          } catch (err) {
            const message = (err as Error).message
            const kind = classifyRerankerFailure(message)
            if (kind === 'corrupt-cache') {
              rerankerDetail = `Model cache looks corrupt (${message}) — recall silently falls back to RRF-only`
              remediation.push(
                `Reranker model cache is corrupt — the classic symptom of a truncated download. Delete ${modelCacheFolder(adapter.modelId)} (PLUR's model cache) and run plur_doctor with retry:true — the model will redownload via the classic (non-Xet) path.`,
              )
            } else {
              rerankerDetail = `Failed to load: ${message} — recall silently falls back to RRF-only`
              remediation.push(
                `Reranker "${rerankerName}" is unavailable while PLUR_RERANKER requests it — recall degrades to RRF order without it. Check connectivity to huggingface.co (first-run download), or unset PLUR_RERANKER to opt out deliberately.`,
              )
            }
          }
          checks.push({ check: 'reranker available', ok: rerankerOk, detail: rerankerDetail })

          // Per-store fit check: run only when the reranker loaded successfully.
          // Cross-encoders can be net-negative out-of-domain — surface the result in
          // doctor so users know whether to keep it enabled.
          if (rerankerOk) {
            try {
              const fitResult = await plur.checkRerankerFit({ rerankerName: rerankerName })
              const sep = fitResult.separability.toFixed(3)
              checks.push({
                check: 'reranker domain fit',
                ok: fitResult.fit,
                detail: fitResult.n_pairs === 0
                  ? 'Not enough engrams to evaluate fit (< 2) — assuming fit'
                  : fitResult.fit
                  ? `Good fit — separability ${sep} on ${fitResult.n_pairs} pairs (threshold ≥ 0.05)`
                  : `Poor fit — separability ${sep} on ${fitResult.n_pairs} pairs (threshold ≥ 0.05). Reranker may be net-negative on this store's domain mix.`,
              })
              if (!fitResult.fit && fitResult.n_pairs > 0) {
                remediation.push(
                  `Reranker "${rerankerName}" shows poor separability (${sep}) on this store's engrams — it may be scoring irrelevant pairs higher than relevant ones. Consider unsetting PLUR_RERANKER or switching to a different tier. The fit check compares same-domain vs cross-domain pair scores; low separability means the model lacks signal on your content.`,
                )
              }
            } catch { /* best-effort — don't let fit check break doctor */ }
          }

          // Per-store eval gate — ADVISORY. Compares
          // rerank-on vs RRF-only ordering on probes synthesized from this
          // store's own engrams. A 'harmful' verdict fails this check and
          // adds remediation, but never auto-disables reranking — the
          // shipping-default decision stays with a human.
          try {
            let evalStatus: { result: RerankerEvalResult; stale: boolean } | null
            let freshlyRun = false
            if (args.rerank_eval === true) {
              const run = await plur.rerankerSelfEval()
              evalStatus = { result: run.result, stale: false }
              freshlyRun = !run.cached
            } else {
              evalStatus = await plur.rerankerEvalStatus(rerankerName)
            }
            if (!evalStatus) {
              checks.push({
                check: 'reranker per-store eval',
                ok: true,
                detail:
                  'Not yet evaluated on this store — cross-encoders can be net-negative out-of-domain. ' +
                  'Run plur_doctor with rerank_eval:true for the advisory self-check before trusting reranked order.',
              })
            } else {
              const r = evalStatus.result
              const harmful = r.verdict === 'harmful'
              const sign = r.delta_mrr >= 0 ? '+' : ''
              const provenance = freshlyRun ? 'measured now' : `cached ${r.evaluated_at}`
              const staleNote = evalStatus.stale ? ' [STALE — store changed since; re-run with rerank_eval:true]' : ''
              checks.push({
                check: 'reranker per-store eval',
                ok: !harmful,
                detail:
                  `${r.verdict} on this store (${provenance}${staleNote}): ` +
                  `ΔMRR ${sign}${r.delta_mrr.toFixed(3)} vs RRF-only over ${r.scored_probes} probes ` +
                  `(hit@1 ${(r.rrf_hit1 * 100).toFixed(0)}%→${(r.rerank_hit1 * 100).toFixed(0)}%, ` +
                  `${r.promotions} promoted / ${r.demotions} demoted, ~${r.mean_rerank_ms.toFixed(0)}ms/probe)`,
              })
              if (harmful) {
                remediation.push(
                  `Per-store self-eval measured reranker "${rerankerName}" as net-negative on THIS store ` +
                  `(ΔMRR ${r.delta_mrr.toFixed(3)}; it demoted known-relevant engrams in ${r.demotions}/${r.scored_probes} probes). ` +
                  `This gate is advisory — reranking remains enabled. Unset PLUR_RERANKER to opt out for this store, ` +
                  `or re-run plur_doctor with rerank_eval:true after the store grows/changes.`,
                )
              }
            }
          } catch (err) {
            checks.push({
              check: 'reranker per-store eval',
              ok: false,
              detail: `self-eval failed: ${(err as Error).message}`,
            })
          }
        }
        const canaryStatuses = await mcpCanary.status()
        for (const cs of canaryStatuses) {
          if (!cs.healthy) {
            checks.push({ check: `capability: ${cs.capability}`, ok: false, detail: cs.warning })
            if (cs.warning) remediation.push(cs.warning)
          }
        }
        // Remote store auth/reachability — without this, doctor would report
        // "healthy" while the enterprise token is expired and writes silently
        // queue. Probe /me per configured remote and decode token expiry.
        // Hosts a FRESH /me probe just reached, so the recall-status block
        // below can defer to live evidence instead of contradicting it.
        const probedOkHosts = new Set<string>()
        try {
          if (skipServers && hasUrlStore) checks.push({ check: 'team servers', ok: true, result: 'not-checked', detail: `not checked: ${not_checked}` })
          const remotes = skipServers ? [] : await plur.checkRemoteHealth({ timeoutMs: 5000 })
          for (const h of remotes) {
            if (h.status === 'ok') probedOkHosts.add(normalizeEndpointUrl(h.url))
            const expiresNote = typeof h.tokenExpiresInDays === 'number'
              ? ` — token ${h.tokenExpiresInDays < 0 ? `expired ${-h.tokenExpiresInDays}d ago` : `expires in ${h.tokenExpiresInDays}d`}`
              : ''
            if (h.status === 'ok') {
              const soon = typeof h.tokenExpiresInDays === 'number' && h.tokenExpiresInDays <= 7
              checks.push({
                check: `remote store: ${h.url}`,
                ok: !soon,
                detail: soon
                  ? `Reachable, but token expires in ${h.tokenExpiresInDays}d — reauth soon`
                  : `Reachable, auth valid${expiresNote}`,
              })
              if (soon) remediation.push(h.enterprise
                ? `Remote ${h.url}: token expires in ${h.tokenExpiresInDays}d — ${enterpriseRecoveryHint(h.url)}.`
                : `Remote ${h.url}: token expires in ${h.tokenExpiresInDays}d — mint a new token (<host>/me/api-keys), update ~/.plur/config.yaml, restart.`)
            } else if (h.tokenEnvUnset) {
              // Nothing was sent; the token's variable is unset. Worded the
              // same as the CLI's `plur doctor`.
              checks.push({ check: `remote store: ${h.url}`, ok: false, detail: tokenEnvUnsetDetail(h.tokenEnvUnset, h.scopes?.[0] ?? h.url) })
              remediation.push(tokenEnvUnsetFix(h.url, h.tokenEnvUnset))
            } else if (h.misconfigured) {
              checks.push({ check: `remote store: ${h.url}`, ok: false, detail: `NEEDS ACTION — ${h.reason}. Queued saves are kept.` })
              remediation.push(`Remote ${h.url}: ${h.reason}. Queued engrams flush on the next session start.`)
            } else if (h.status === 'auth_expired') {
              checks.push({ check: `remote store: ${h.url}`, ok: false, detail: `AUTH FAILED${expiresNote} — team-scoped writes are queuing to the outbox, not syncing. (${h.reason ?? ''})` })
              remediation.push(h.enterprise
                ? `Remote ${h.url}: re-authenticate — ${enterpriseRecoveryHint(h.url)}.`
                : `Remote ${h.url}: re-authenticate — open <host>/auth/github (or <host>/me/api-keys) in a browser, paste the token into ~/.plur/config.yaml, then restart Claude/MCP so it reloads. Queued engrams flush on next session_start.`)
            } else {
              checks.push({ check: `remote store: ${h.url}`, ok: false, detail: `Unreachable (${h.reason ?? 'network error'}) — writes queue locally until it recovers.` })
              remediation.push(`Remote ${h.url}: unreachable — check connectivity/VPN. Reads fall back to local; writes queue in the outbox.`)
            }
          }
        } catch { /* best-effort — never let the remote probe break doctor */ }
        // Records the owner asked for and nothing writes.
        try {
          const problem = perSaveRecordsProblem(plur.storageRoot)
          if (problem) {
            checks.push({ check: 'provenance records', ok: false, detail: problem })
            remediation.push(`Tell the user: ${problem}`)
          }
        } catch { /* best-effort, as above */ }
        // What a team server added after sign-in; only the owner accepts it.
        try {
          for (const line of describeHeldClaims(plur.heldServerClaims())) {
            checks.push({ check: 'team server claims', ok: false, detail: line })
            remediation.push(`Tell the user: ${line}`)
          }
        } catch { /* best-effort, as above */ }
        // Live-recall leg status per host, fed by the last recall
        // outcomes (not by a fresh probe) — this is what tells the user WHY
        // recent recalls served local-only, including states /me can't see
        // (rate_limited, unsupported, circuit-breaker cooldown, silent scope
        // narrowing via dropped_scopes).
        try {
          for (const s of plur.remoteStoreStatus()) {
            const dropped = s.dropped_scopes?.length ? ` (dropped scopes: ${s.dropped_scopes.join(', ')})` : ''
            const failed = s.status !== 'ok' || (s.dropped_scopes?.length ?? 0) > 0
            // An observation describes the moment it was taken. Past the TTL,
            // or once a fresh /me probe has reached the host, it is history —
            // report it as history rather than as a live fault, and do not
            // hand the operator remediation for a problem that may be over.
            // Both facts are stated so nothing is silently dropped.
            const stale = (s.age_ms ?? 0) > REMOTE_STATUS_TTL_MS
            // Same rule the invalidation path uses: a successful /me probe
            // contradicts a network-class failure only. An authorization or
            // endpoint-support failure is not disproved by a different route
            // succeeding, and downgrading it here would hide a live problem
            // behind a green check.
            const contradicted = probedOkHosts.has(s.host) && PROBE_CLEARABLE_STATES.has(s.status)
            const historical = failed && (stale || contradicted)
            if (historical) {
              const why = contradicted
                ? 'the /me probe above just reached this host, so this is not the current state'
                : 'older than the status TTL, so this is not the current state'
              checks.push({
                check: `remote recall: ${s.host}`,
                ok: true,
                detail: `Last live recall: ${s.status}${dropped} ${formatAge(s.age_ms)} — ${why}. Recalls at that time served local results only.`,
              })
              continue
            }
            checks.push({
              check: `remote recall: ${s.host}`,
              ok: !failed,
              detail: failed
                ? `Last live recall: ${s.status}${dropped} ${formatAge(s.age_ms)} — recent recalls served local results only.`
                : `Last live recall ok (${s.count} row(s) in ${s.ms}ms) ${formatAge(s.age_ms)}`,
            })
            const fix = doctorRemoteRemediation(s)
            if (fix) remediation.push(fix)
          }
          // (url, token) fan-out sanity: differing tokens per endpoint mean
          // one POST per token on every recall — a misconfiguration.
          for (const c of plur.remoteEndpointTokenConflicts()) {
            checks.push({
              check: `remote store tokens: ${c.url}`,
              ok: false,
              detail: `${c.tokens} distinct tokens configured for this endpoint — recall dials once per (url, token).`,
            })
            remediation.push(`Remote ${c.url}: ${c.tokens} distinct tokens are configured across its store entries — consolidate to one token in ~/.plur/config.yaml so recall dials the host once.`)
          }
        } catch { /* best-effort — never let recall status break doctor */ }
        // Report the SURFACE alongside the health. An agent that cannot
        // find `plur_stores_list` by name needs to learn it moved under
        // plur_admin — and doctor is the one door that is name-stable across
        // profiles, so it is where that answer belongs. Without this, doctor
        // can report green while the caller concludes the MCP is gone.
        const tool_surface = describeToolSurface()
        // The folder map: a broken folders.yaml pauses every memory tool, so
        // doctor says so the way plur_status and the CLI `plur doctor` do: the
        // same folder_map, a failing check, the repair.
        const folderMap = folderMapStatus(plur.storageRoot)
        if (folderMap.folder_map) {
          const fm = folderMap.folder_map as { file: string; problem: string; advice: string }
          checks.push({ check: 'folder map', ok: false, detail: `${fm.file} ${fm.problem}` })
          remediation.push(`Folder map: ${fm.file} ${fm.problem}. ${fm.advice}`)
        } else {
          checks.push({ check: 'folder map', ok: true, detail: 'folders.yaml is readable (or absent: no decisions yet)' })
        }
        const suppressions = suppressionProblem(plur.storageRoot)
        if (suppressions) {
          checks.push({ check: 'forgotten values', ok: false, detail: suppressions })
          remediation.push(suppressions)
        }
        const server_stores = skipServers ? [] : await plur.checkServerStores().catch(() => [{
          url: 'configuration', ok: false,
          checks: [{ name: 'reachable', result: 'could-not-check', detail: 'server diagnostics could not be completed' }],
        }])
        for (const server of server_stores) for (const c of server.checks) {
          checks.push({ check: `server ${server.url}: ${c.name}`, ok: c.result === 'ok', result: c.result,
            detail: `${c.result === 'could-not-check' ? 'could not check: ' : ''}${c.detail}` })
        }
        if (server_stores.some(s => !s.ok)) remediation.push('Resolve the failed or unavailable server checks above; run plur-enterprise init to repair sign-in or refresh setup.')
        return {
          ok: checks.every(c => c.ok),
          checks,
          server_stores,
          ...(not_checked ? { not_checked } : {}),
          ...folderMap,
          embedder: {
            before_probe: before,
            after_probe: after,
          },
          capabilities: canaryStatuses,
          tool_surface,
          remediation: remediation.length > 0 ? remediation : [checks.every(c => c.ok) ? (not_checked ? `The checks that ran passed. The model ${skipServers ? 'and the servers were' : 'was'} not checked: ${not_checked}.` : 'All checks passed — PLUR is healthy.') : 'Resolve the failed checks above.'],
        }
      },
    },

    {
      name: 'plur_session_start',
      description: 'Start a session — inject relevant engrams for your task. Call at the beginning of every session.',
      // Not read-only: start registers the session's scope, flushes the
      // remote-write outbox (pushes to remote stores) and writes telemetry. It
      // only replays writes already asked for, so it is not destructive.
      annotations: { title: 'Session Start', readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'What you are working on (triggers engram injection)' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Tags to filter injected engrams' },
          default_scope: { type: 'string', description: 'Default scope for plur_learn calls this session when no explicit scope is provided. Only set this if you want ALL engrams to route to a specific store. Usually, leave unset and pass scope per-engram based on relevance.' },
          session_id: { type: 'string', description: 'With page: the session whose further memory pages to return (from the first plur_session_start response).' },
          page: { type: 'number', description: 'A later page (2, 3, …) of a session start whose memory did not fit one response (memory.status "paged"); pass it with session_id. Starts no new session.' },
        },
        required: ['task'],
      },
      handler: async (args, plur) => {
        // A later page of an earlier start's memory (#1045): no new session,
        // no flush, no injection.
        if (args.page !== undefined) return sessionStartPage(String(args.session_id ?? ''), Number(args.page))
        // The injection's deadline counts from when the request arrived, not
        // from after the warm-up below.
        const deadline_at = Date.now() + resolveRecallDeadlineMs()
        // Fresh canary window per session — health detection is per-session,
        // not per-process, so one learn_activity signal cannot keep the canary
        // healthy for the whole server lifetime. Ticking happens once per tool
        // call in the server dispatch loop.
        mcpCanary.reset()
        mcpCanary.signal('session_start_hook')
        // A company server's scopes are refreshed in the background —
        // started here when none is in flight, never awaited. The guide below
        // is built from the cached scopes.
        startBackgroundDiscovery(plur)
        const crypto = await import('crypto')
        const session_id = crypto.randomUUID()
        const task = args.task as string
        const tags = args.tags as string[] | undefined

        // Initialize session telemetry — tracks per-pack injection counts.
        // TTL cleanup runs here to evict any unclosed sessions from prior starts.
        _cleanExpiredSessions(plur)
        // What extensions do in a call that names no session counts for the one open session.
        plur.openSession = _implicitSessionId
        _sessionTelemetry.set(session_id, {
          pack_counts: {},
          injection_calls: 0,
          started_at: new Date().toISOString(),
        })

        // Auto-discovery happens in Plur constructor — no manual call needed.

        // Flush outbox — retry pending remote writes
        let outbox_result: { flushed: number; failed: number; expired_warnings: string[] } | undefined
        let outbox_error: string | undefined
        try {
          outbox_result = await plur.flushOutbox()
        } catch (err) {
          // SURFACED, not swallowed. The `outbox` field below is only added when
          // `outbox_result` is truthy, so without this a FAILED flush would be
          // indistinguishable from one with nothing to flush, and an agent
          // caller would report success while engrams routed to a remote store
          // stay queued indefinitely. A log line inside `flushOutbox` is not a
          // report to the caller.
          outbox_error = (err as Error).message
        }
        // Queued writes that no retry will deliver (401/403/404/422, a
        // write refusal, no writable store). Read AFTER the flush, so it
        // reports what is still stuck. Best-effort: never fails session start.
        let outbox_needs: OutboxSummary | undefined
        let outbox_summary: OutboxSummary | undefined
        try {
          outbox_summary = await plur.outboxSummary()
          if (outbox_summary.needs_action > 0) outbox_needs = outbox_summary
        } catch { /* reported via outbox_error when the store itself is the problem */ }

        // Surface writable remote scopes so the AI caller knows what's available.
        // NOTE: we do NOT auto-set session scope FROM REMOTE STORES — the AI
        // caller must judge per-engram whether it belongs on the enterprise
        // store or stays local. Auto-setting all engrams to remote would
        // route personal/project-local knowledge to the team store.
        //
        // Each writable scope is enriched with its self-describing metadata
        // (description + covers) so the AI caller can see what each scope is
        // FOR when deciding routing. Additive — the { scope, url } shape is
        // preserved; description/covers appear only when the scope declares
        // them.
        const remote_scopes = plur.getWritableRemoteScopes().map(s => {
          const md = plur.getScopeMetadata(s.scope)
          return {
            ...s,
            ...(md?.description ? { description: md.description } : {}),
            ...(md?.covers && md.covers.length > 0 ? { covers: md.covers } : {}),
          }
        })

        // Project scope detection — read .plur.yaml from the MCP
        // server's cwd. Walking stops at .git boundary and refuses
        // .plur.yaml in HOME (privacy guard). When the project declares a
        // scope, auto-apply it as the session default UNLESS the caller
        // explicitly passed a different default_scope. Only from a trusted
        // directory (readTrustedProjectConfig).
        const projectConfig = readTrustedProjectConfig(plur)
        const explicit_default_scope = (args.default_scope as string | undefined) ?? null
        // The folder map's scope for this workspace, set by the server's
        // folder gate: a map entry's scope, else a trusted .plur.yaml's, which
        // is what the editor hooks use. Never from the client: it travels under
        // a Symbol key, which JSON cannot carry. Through the server, the
        // workspace resolver decides: every root must agree, and its "no scope"
        // is final — the server cwd's .plur.yaml is NOT a fallback after it.
        // Outside the server (no context), the cwd's trusted .plur.yaml.
        const folderCtx = _folderContext(args)
        let workspace: { scope: string | null; key: string } | null = null
        if (folderCtx) { try { workspace = await folderCtx.resolve() } catch { workspace = null } }
        const folder_scope = folderCtx ? (workspace?.scope ?? null) : null
        const default_scope = explicit_default_scope ?? (folderCtx ? folder_scope : (projectConfig.scope ?? null)) ?? null
        const scope_source = explicit_default_scope
          ? 'caller'
          : folder_scope && folder_scope !== projectConfig.scope
            ? 'folder-map'
            : default_scope
              ? 'project-config'
              : 'none'

        // Surface the project domain the same way. `scope` and `domain` sit
        // adjacent in .plur.yaml and in `plur init`'s own usage line, so a user
        // reasonably reads them as a pair. plur_learn defaults from it; this
        // makes the default visible at session start rather than implicit.
        const default_domain = projectConfig.domain ?? null

        // Always reset _sessionScope BEFORE possibly setting it. The MCP server
        // is one long-lived process serving many sequential session_start calls;
        // without this reset, a default_scope set in session A leaks into every
        // subsequent session that didn't pass its own default_scope.
        // Through the server, the process-wide slot is never set: a write that
        // names no session must not inherit the default of whichever session
        // started last, nor outlive it. Outside the server it is reset/set.
        if (!folderCtx) plur.setSessionScope(default_scope)
        // ALSO register the default under this session's own key, so a
        // caller that threads session_id through plur_learn / plur_recall /
        // plur_session_scope keeps its scope even when another session starts
        // later and resets the process slot above (per-session isolation).
        // Cleared at plur_session_end / TTL eviction.
        plur.setSessionScope(default_scope, { session: session_id })
        {
          // Record the start default + its provenance in the session-keyed
          // telemetry record: plur_session_scope op:"clear" reverts to it and
          // op:"show" reports how the effective scope was derived.
          const t = _sessionTelemetry.get(session_id)
          if (t) {
            t.default_scope = default_scope
            t.default_scope_source = scope_source as 'caller' | 'folder-map' | 'project-config' | 'none'
            // The workspace this default belongs to.
            if (workspace) { t.workspace_key = workspace.key; t.workspace_scope = workspace.scope }
          }
        }

        // Get store stats for context.
        //
        // Belt and braces: `status()` reports unreadable artifacts instead of
        // throwing, but starting a session is not worth failing over
        // STATISTICS under any circumstance — this is a decorative field.
        // Whatever went wrong is surfaced through `store_errors` below rather
        // than by refusing to start.
        const status = await plur.status().catch(() => null)
        const store_stats = {
          // Local, so it does not change once warmRemoteCaches() below
          // has filled the remote caches (a second session_start used to count them).
          engram_count: status?.local_engram_count ?? 0,
          episode_count: status?.episode_count ?? 0,
          pack_count: status?.pack_count ?? 0,
        }
        // Surface a broken artifact where the operator will actually see it —
        // the session opener — rather than only in `plur status`.
        const store_errors = status?.store_errors ? redactStoreErrors(status.store_errors) : undefined

        // Warm remote store caches before injection
        // Ensures enterprise engrams are available for the first injectHybrid call.
        await plur.warmRemoteCaches().catch(() => {})

        // Inject relevant engrams
        let engrams: { text: string; count: number; injected_ids: string[] } | null = null
        // The id a rating can name, what extensions did, and who refused it when one did.
        let fromExtensions: Record<string, unknown> = {}
        // remote-only folder: whether the team server served this injection;
        // the session says so when it did not.
        let remoteOnlyStatus: RemoteOnlyStatus | undefined
        // What the injection's server leg did on THIS call.
        let injectionReport: { remote?: RecallRemoteReport; results_complete?: boolean; degraded_reason?: string; embedder_error?: string } = {}
        try {
          const result = await plur.injectHybrid(task, {
            scope: tags?.length ? `tags:${tags.join(',')}` : undefined,
            budget: plur.injectionBudget(), // #2001: the same budget as every harness
            session_id, // stamped on the co_injection provenance event
            source: 'session_start',
            trigger: 'tool', // #1973: plur_session_start is a tool call
            remote_timeout_ms: WARM_REMOTE_RECALL_TIMEOUT_MS, // session_start warm budget
            deadline_at,
          })
          remoteOnlyStatus = result.remote_only
          fromExtensions = { ...extensionFields(result), ...(result.count === 0 && result.warnings ? { injection_warnings: result.warnings } : {}) }
          injectionReport = {
            remote: result.remote,
            results_complete: result.results_complete,
            ...(result.degraded_reason ? { degraded_reason: result.degraded_reason } : {}),
            ...((result.mode === 'hybrid-degraded' || result.degraded_reason) && result.embedder_error ? { embedder_error: result.embedder_error } : {}),
          }
          _recordInjectionTelemetry(session_id, result.injected_packs)
          if (result.count > 0) {
            // CONSTRAINTS FIRST — deliberate, do not reorder.
            // A session_start payload can exceed the host's tool-result limit and
            // be spilled to a file, leaving the agent a pointer it may only read
            // the head of. Whatever is emitted first is what actually gets read,
            // and a long DIRECTIVES section would push CONSTRAINTS past it.
            // Prohibitions outrank process hygiene at every budget.
            const lines: string[] = []
            if (result.constraints) lines.push('## CONSTRAINTS\n', result.constraints)
            if (result.directives) lines.push('\n## DIRECTIVES\n', result.directives)
            if (result.consider) lines.push('\n## ALSO CONSIDER\n', result.consider)
            // Name the pinned rules that did NOT fit, in the payload the
            // agent reads. An engram the user pinned and the budget dropped is
            // exactly the case where silence is worst — the user believes a
            // standing rule is loaded and it is not.
            if (result.omitted_pinned?.length) {
              lines.push(
                '\n## PINNED, NOT LOADED\n',
                `${result.omitted_pinned.length} pinned engram(s) did not fit this injection: `
                + `${result.omitted_pinned.map(o => o.id).join(', ')}. `
                + 'Treat them as unread, not as absent — recall one explicitly if the task touches it.',
              )
            }
            engrams = { text: lines.join('\n'), count: result.count, injected_ids: result.injected_ids }
          }
        } catch {
          // Fall back to BM25 if hybrid unavailable
          const result = await plur.inject(task, {
            scope: tags?.length ? `tags:${tags.join(',')}` : undefined,
            budget: plur.injectionBudget(),
            session_id,
            source: 'session_start',
            trigger: 'tool', // #1973
          })
          remoteOnlyStatus = result.remote_only
          fromExtensions = { ...extensionFields(result), ...(result.count === 0 && result.warnings ? { injection_warnings: result.warnings } : {}) }
          _recordInjectionTelemetry(session_id, result.injected_packs)
          if (result.count > 0) {
            // CONSTRAINTS FIRST — deliberate, do not reorder.
            // A session_start payload can exceed the host's tool-result limit and
            // be spilled to a file, leaving the agent a pointer it may only read
            // the head of. Whatever is emitted first is what actually gets read,
            // and a long DIRECTIVES section would push CONSTRAINTS past it.
            // Prohibitions outrank process hygiene at every budget.
            const lines: string[] = []
            if (result.constraints) lines.push('## CONSTRAINTS\n', result.constraints)
            if (result.directives) lines.push('\n## DIRECTIVES\n', result.directives)
            if (result.consider) lines.push('\n## ALSO CONSIDER\n', result.consider)
            // Name the pinned rules that did NOT fit, in the payload the
            // agent reads. An engram the user pinned and the budget dropped is
            // exactly the case where silence is worst — the user believes a
            // standing rule is loaded and it is not.
            if (result.omitted_pinned?.length) {
              lines.push(
                '\n## PINNED, NOT LOADED\n',
                `${result.omitted_pinned.length} pinned engram(s) did not fit this injection: `
                + `${result.omitted_pinned.map(o => o.id).join(', ')}. `
                + 'Treat them as unread, not as absent — recall one explicitly if the task touches it.',
              )
            }
            engrams = { text: lines.join('\n'), count: result.count, injected_ids: result.injected_ids }
          }
        }

        // Pick the right guide based on store state
        let guide: string
        if (engrams) {
          guide = `Session started with ${engrams.count} engrams from ${store_stats.engram_count} total. Remember to call plur_learn when corrected and plur_session_end before the conversation ends.`
        } else if (store_stats.engram_count === 0) {
          guide = PLUR_GUIDE_EMPTY
        } else {
          guide = `${PLUR_GUIDE}\n\nYou have ${store_stats.engram_count} engrams but none matched this task. Call plur_learn to capture new learnings from this session.`
        }

        // Detect fresh install: no engrams AND no episodes = never used before
        const isFreshInstall = store_stats.engram_count === 0 && store_stats.episode_count === 0

        // Version staleness check — zero-cost cache read; it starts no
        // refresh once the process is offline
        const versionCheck = getCachedUpdateCheck(PLUR_PACKAGE)
        let version_warning: string | undefined
        if (versionCheck?.updateAvailable && versionCheck.latest) {
          const behind = minorVersionsBehind(versionCheck.current, versionCheck.latest)
          if (behind > 2) {
            version_warning = `CRITICAL: Running PLUR v${versionCheck.current} — latest is v${versionCheck.latest} (${behind} minor versions behind). Known bugs may be present. Update immediately: ${UPDATE_COMMAND} (install the latest version globally; tool configs record the exact version)`
            guide = `⚠️ ${version_warning}\n\n${guide}`
          } else {
            version_warning = `Update available: PLUR v${versionCheck.current} → v${versionCheck.latest}. Run: ${UPDATE_COMMAND} (tool configs record the exact version)`
          }
        }

        // An untrusted .plur.yaml was ignored — say so up front,
        // with the file and the one command that changes it.
        if (projectConfig.warning) {
          guide = `⚠️ ${projectConfig.warning}\n\n${guide}`
        }

        // remote-only folder: where memory goes replaces the project-scope
        // guidance below (a `.plur.yaml` scope does not apply there), and an
        // unreachable team server is said up front — once, at session start.
        const remoteOnly = plur.remoteOnlyFolder()
        const remoteOnlyNotice = remoteOnlyStatus && !remoteOnlyStatus.served ? remoteOnlyUnservedNotice(remoteOnlyStatus) : undefined
        if (remoteOnlyNotice) guide = `⚠️ ${remoteOnlyNotice}\n\n${guide}`
        // Project scope guidance — surface auto-detected project
        // scope so the agent knows engrams will be tagged with it.
        if (remoteOnly) {
          guide += `\n\n${remoteOnlySessionLine(remoteOnly)}`
        } else if (scope_source === 'folder-map') {
          guide += `\n\nThis folder's scope: "${default_scope}" (from your folder map, plur folders). ` +
            `plur_learn calls without an explicit scope will be tagged with this scope. Pass scope: "global" only ` +
            `for genuinely cross-project knowledge.`
        } else if (scope_source === 'project-config') {
          guide += `\n\nAuto-detected project scope: "${default_scope}" (from .plur.yaml in the current project). ` +
            `plur_learn calls without an explicit scope will be tagged with this scope, keeping this project's ` +
            `knowledge separate from your other projects. Pass scope: "global" only for genuinely cross-project ` +
            `knowledge (general coding conventions, language gotchas, tool quirks).`
        } else if (scope_source === 'none') {
          // No project scope detected — warn about cross-project context bleed
          // (agents that don't pass scope get 'global', and global pollutes
          // every future session). With synced covers, a genuinely-unscoped
          // write can AUTO-ROUTE to a covers-matching team scope, so it is not
          // always tagged "global".
          guide += `\n\n⚠️ No project scope detected. plur_learn calls without explicit scope may AUTO-ROUTE to a ` +
            `registered team scope whose covers confidently match the engram's domain/tags (the response reports ` +
            `\`routed\` when that happens); otherwise they land at the unscoped default "global" and will appear in ` +
            `EVERY project's future sessions. Create a .plur.yaml NOW to prevent this: ` +
            `scope: "project:<your-project-name>". (This is every project's PERSONAL recall context, NOT team ` +
            `shared stores — use an explicit shared scope like project:/group: to reach a team store.) ` +
            `Note: an explicit scope=global RECALL surfaces all your personal engrams, but scope=global INJECT is ` +
            `targeted to the global namespace only — don't be surprised if a local engram a global recall finds is ` +
            `absent from a global inject.`
        }

        // Append remote scope guidance to guide text
        if (remote_scopes.length > 0) {
          // Scope names/descriptions render into the guide — the agent's
          // directive surface. Strip control chars + bound length so a server- or
          // config-supplied value can't inject instructions. (`me()` already
          // validates /me scope grammar; this also covers config-sourced metadata.)
          const safe = (x: unknown) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
          // When a scope declares self-describing metadata, show what
          // it's FOR (description + covers) inline so the agent can route by
          // purpose, not just by name. Falls back to the bare "scope" name.
          // A company server can grant hundreds of scopes; the guide
          // names the first GUIDE_SCOPE_LIST_MAX and counts the rest
          // (`remote_scopes` keeps the full list).
          const scopeList = remote_scopes.slice(0, GUIDE_SCOPE_LIST_MAX).map(s => {
            const detail = [
              s.description ? `— ${safe(s.description)}` : '',
              s.covers && s.covers.length > 0 ? `(covers: ${s.covers.map(safe).join(', ')})` : '',
            ].filter(Boolean).join(' ')
            return detail ? `"${safe(s.scope)}" ${detail}` : `"${safe(s.scope)}"`
          }).join('; ') + (remote_scopes.length > GUIDE_SCOPE_LIST_MAX ? `; +${remote_scopes.length - GUIDE_SCOPE_LIST_MAX} more` : '')
          // A remote-only folder has one place for memory, named above: the
          // choice between a personal and a team scope is not offered there.
          if (!remoteOnly) guide += default_scope
            ? `\n\nSession default scope is set to "${default_scope}". To route an engram to a remote ` +
              `enterprise store instead, pass scope explicitly to plur_learn (available remote scopes: ${scopeList}).`
            // Unscoped writes are not guaranteed to land at "global" —
            // covers-matching ones auto-route to the shared team store.
            : `\n\nRemote store scopes available: ${scopeList}. Set scope PER ENGRAM by content: when an engram is ` +
              `relevant to the team (engineering patterns, architecture decisions, project conventions), set scope to ` +
              `the matching remote scope in plur_learn. Personal preferences, local project details, and corrections ` +
              `specific to your workflow can be left unscoped — but note an unscoped write whose domain/tags ` +
              `confidently match a team scope's covers AUTO-ROUTES to that shared team store (the response reports ` +
              `\`routed\` when that happens); otherwise it lands at the unscoped default, "global" — the ` +
              `cross-project personal namespace. Do NOT rely on auto-routing for TEAM knowledge — set the matching ` +
              `scope explicitly; a weak or absent covers match falls back to "global" and never reaches the shared store.`

          // Surface authorized-but-unregistered scopes. Best-effort:
          // gated to enterprise users (remote stores configured), bounded by a
          // short timeout, and fully swallowed on error — never blocks or fails
          // session_start. Only hints when there's actually something to add.
          try {
            // An endpoint served by a company server entry is not
            // probed here — its /me runs in the background (never awaited).
            // `discovery: false` (createServer) sends no /me at all.
            const background = serverEndpointKeys(plur)
            const endpoints = plur._distinctRemoteEndpoints()
            const legacy = isDiscoveryEnabled(plur) ? endpoints.filter(e => !background.has(normalizeEndpointUrl(e.url)) && !plur._withholdsServer(e.url)) : []
            const discoveries = legacy.length === 0 ? []
              : legacy.length === endpoints.length
              ? await plur.discoverRemoteScopes({ timeoutMs: 3000 })
              : (await Promise.all(legacy.map(e => plur.discoverRemoteScopes({ url: e.url, timeoutMs: 3000 })))).flat()
            // Persist covers/description/sensitivity so suggestScope activates.
            plur.persistScopeMetadata(discoveries)
            // Surface auth/reachability failures LOUDLY. discoverRemoteScopes
            // already probed /me per URL — a failure here means team-scoped writes
            // are silently queuing to the outbox. Don't swallow it.
            const failures = discoveries.filter(d => !d.ok)
            if (failures.length > 0) {
              const authExpired = failures.some(f => /\b40[13]\b/.test(f.error ?? ''))
              // The count is what is QUEUED, not what this flush failed on.
              // `outbox_result.failed` counts only entries this flush
              // attempted and lost — when the host is in breaker cooldown the
              // flush attempts nothing and `failed` is 0 while team writes sit
              // queued. The pending total is the number the user needs to act on.
              const pending = await plur.outboxCount().catch(() => outbox_result?.failed ?? 0)
              const urls = [...new Set(failures.map(f => f.url))].join(', ')
              guide += authExpired
                ? `\n\n⚠️ ENTERPRISE STORE AUTH FAILED (token expired/invalid): ${urls}. ` +
                  `Team-scoped engrams are NOT syncing` + (pending > 0 ? ` — ${pending} queued in the outbox` : '') +
                  `. Reauth: open <host>/auth/github (or <host>/me/api-keys) in a browser, paste the token into ` +
                  `~/.plur/config.yaml, then restart Claude/MCP. Queued engrams flush on the next session_start.`
                : `\n\n⚠️ ENTERPRISE STORE UNREACHABLE: ${urls}. ` +
                  `Reads fall back to local; team-scoped writes queue in the outbox` +
                  (pending > 0 ? ` (${pending} pending — inspect with plur_outbox, retry with plur_outbox {flush:true})` : '') +
                  ` until it recovers. Check connectivity/VPN.`
            }
            // A QUIET, per-scope-aware hint. `d.unregistered` already
            // excludes dismissed scopes; also drop personal-family (they can't be
            // registered from discovery). Point at the user-facing `plur scopes`
            // CLI for the actual register/dismiss decision.
            const offerable = [...new Set(discoveries.filter(d => d.ok).flatMap(d => d.unregistered))].filter(isSharedScope)
            if (offerable.length > 0) {
              guide += `\n\n🔎 ${offerable.length} authorized scope(s) not yet registered. Tell the user they can run ` +
                `\`plur scopes\` to register or dismiss them per-scope (dismissed scopes stop being offered; ` +
                `\`plur scopes --reoffer\` re-surfaces them).`
            }
          } catch { /* discovery is best-effort — never block session_start */ }

          // Proactive token-expiry warning — purely local JWT decode, no
          // network round-trip. Catches a silent expiry before it bites.
          try {
            for (const t of plur.remoteTokenExpiries()) {
              const recovery = t.enterprise ? enterpriseRecoveryHint(t.url) : null
              if (t.expired) {
                guide += recovery
                  ? `\n\n⚠️ Enterprise token for ${t.url} EXPIRED ${t.expiresAt ?? ''}. ${recovery}.`
                  : `\n\n⚠️ Enterprise token for ${t.url} EXPIRED ${t.expiresAt ?? ''}. Reauth and restart to resume team sync.`
              } else if (typeof t.expiresInDays === 'number' && t.expiresInDays <= 7) {
                guide += recovery
                  ? `\n\n⏳ Enterprise token for ${t.url} expires in ${t.expiresInDays}d. ${recovery}.`
                  : `\n\n⏳ Enterprise token for ${t.url} expires in ${t.expiresInDays}d. Mint a fresh one (<host>/me/api-keys) before it lapses.`
              }
            }
          } catch { /* best-effort */ }
        }

        // Each company server's discovery status, from the background
        // refresh (never awaited). A refused key or failed check is said in
        // the guide too: the warning above does not probe these.
        let server_discovery: ReturnType<typeof discoverySummary> = []
        try {
          server_discovery = discoverySummary(plur)
          for (const w of discoveryWarnings(server_discovery)) guide += `\n\n${w}`
        } catch { /* a status row is never worth failing session_start over */ }

        let server_status: string[] = []
        try {
          server_status = folderCtx?.serverStatus
            ? await folderCtx.serverStatus(explicit_default_scope ?? undefined)
            : await plur.serverSessionLines(process.cwd(), default_scope
              ? { mode: 'on', source: 'map', remoteAllowed: true, scope: default_scope } : undefined)
        } catch {
          server_status = ['PLUR → server · ⚠ cached status could not be read; run plur doctor']
        }
        for (const line of server_status) guide += `\n\n${line}`

        // The lean surface is invisible in tools/list, and session_start
        // is the first tool an agent calls — one line here tells it the
        // gateway exists BEFORE it ever misses a name and concludes the MCP
        // is down. Silent under 'full', where nothing is hidden.
        // The queue, short (#1969): writes that will not deliver, one line per
        // reason with the step `plur doctor` gives; writes only waiting for
        // the server keep the retry wording.
        if (outbox_summary) {
          const lines = describeOutboxForSession(outbox_summary, { retryHint: 'the next session start or plur_sync', host: plur.remedyHost })
          if (lines.length) guide += `\n\n${lines.join('\n')}`
        }

        // The Desktop extension came without the library before too, so it lost nothing.
        const semantic = plur.remedyHost === 'claude-desktop' ? null : semanticSearchNotice(session_id)
        if (semantic) guide += `\n\n${semantic}`

        const session_tool_profile = activeToolProfile()
        if (session_tool_profile !== 'full') {
          guide += `\n\nTool profile "${session_tool_profile}": most plur_* tools are not exposed by name — ` +
            'call them via plur_admin { action: "<tool name>", args: {...} } ' +
            '(send { action: "help" } for the full action list).'
        }

        const sessionResponse: Record<string, unknown> = {
          session_id,
          engrams: engrams ?? [],
          ...fromExtensions,
          store_stats,
          ...(store_errors ? { store_errors } : {}),
          guide,
          server_status,
          // Remote scope routing info
          ...(remote_scopes.length > 0 ? { remote_scopes } : {}),
          // Each company server's cached scope count and discovery
          // status (`pending` while the background refresh is in flight).
          ...(server_discovery.length > 0 ? { discovery: server_discovery } : {}),
          ...(default_scope ? { default_scope, scope_source } : {}),
          ...(default_domain ? { default_domain, domain_source: 'project-config' as const } : {}),
          ...(projectConfig.warning ? { project_config_warning: projectConfig.warning } : {}),
          // The injection's per-call remote report (added fields).
          remote: injectionReport.remote ?? { state: 'not_dialed', hosts: [] },
          results_complete: injectionReport.results_complete ?? false,
          ...(injectionReport.degraded_reason ? { degraded_reason: injectionReport.degraded_reason } : {}),
          ...(injectionReport.embedder_error ? { embedder_error: injectionReport.embedder_error } : {}),
          // Ask LLM to check back — MCP can't push, but we can request a follow-up
          follow_up: store_stats.engram_count === 0
            ? 'This is a fresh store with 0 engrams. After your first exchange with the user, review what you learned and call plur_learn for any corrections, preferences, or patterns. Build the memory from this session.'
            : undefined,
          // On fresh install, suggest hook setup for reliable injection
          // Neither a remote-only folder nor the Desktop extension is what the hooks are for.
          setup_hint: isFreshInstall && !remoteOnly && plur.remedyHost !== 'claude-desktop'
            ? 'IMPORTANT: For reliable memory injection, ask the user to run: npx @plur-ai/cli init — this installs Claude Code hooks that automatically inject engrams at conversation start and after context compaction. Without hooks, memory injection depends on you remembering to call plur_session_start.'
            : undefined,
          // Outbox flush results
          ...(outbox_result && (outbox_result.flushed > 0 || outbox_result.failed > 0) ? {
            outbox: {
              flushed: outbox_result.flushed,
              pending: outbox_result.failed,
              // One line per reason, not one per write (#1969).
              warnings: collapseFlushWarnings(outbox_result.expired_warnings),
            },
          } : {}),
          ...(outbox_error ? {
            outbox_error,
            outbox_warning:
              `The outbox flush failed — ${outbox_error}. Engrams routed to a remote store are `
              + `still queued locally and were NOT pushed. They retry on the next session_start or plur_sync.`,
          } : {}),
          // Writes a retry cannot deliver — count, scope, reason, next step.
          ...(outbox_needs ? {
            outbox_needs_action: { count: outbox_needs.needs_action, scopes: outbox_needs.scopes },
          } : {}),
          // Version staleness warning
          ...(version_warning ? { version_warning, version: VERSION } : {}),
          ...(remoteOnly ? {
            remote_only: {
              folder: remoteOnly.folder,
              scope: remoteOnly.scope,
              served: remoteOnlyStatus?.served ?? false,
              ...(remoteOnlyStatus?.host ? { host: remoteOnlyStatus.host } : {}),
              ...(remoteOnlyStatus?.reason ? { reason: remoteOnlyStatus.reason } : {}),
              ...(remoteOnlyNotice ? { notice: remoteOnlyNotice } : {}),
            },
          } : {}),
        }
        // Per-host remote recall degradation from the injection
        // above — attached only when a host is non-ok or scope-narrowed.
        attachRemoteStoreDegradation(sessionResponse, plur)
        // Held under the size budget; `memory` says loaded or paged (#1045).
        return fitSessionStartResponse(sessionResponse)
      },
    },

    {
      name: 'plur_session_scope',
      description:
        'Adjust or inspect the session default write scope MID-session — narrow, expand, or switch context without ' +
        'restarting the session. op:"set" replaces the default scope used by unscoped plur_learn calls for the ' +
        'rest of the session AND the org context that decides which enterprise hosts plur_recall dials (it needs an open ' +
        'session: with none open it refuses, since no id-less call reads a session-less slot); op:"show" ' +
        'reports the effective scope and how it was derived (project config, session_start default, or a mid-session ' +
        'set); op:"clear" reverts to the scope the session started with. Use when the conversation genuinely pivots — ' +
        'a focused bug fix surfacing a team-wide architecture insight, or switching to another org\'s project. Do NOT ' +
        'oscillate scope call-by-call: for a one-off write to a different scope, pass scope explicitly on that ' +
        'plur_learn instead (explicit per-call scope always beats the session default). Every change is logged as a ' +
        'session_scope_changed history event.',
      annotations: { title: 'Session scope', destructiveHint: false, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          op: {
            type: 'string',
            enum: ['set', 'show', 'clear'],
            description: 'set: replace the session default write scope; show: report the effective scope and its derivation; clear: revert to the session-start default.',
          },
          scope: {
            type: 'string',
            description: 'New session default scope (op:"set" only), e.g. "project:myapp" or "group:org/team". Must match a configured store scope to route writes to a remote store — other strings stay local under that namespace.',
          },
          reason: {
            type: 'string',
            description: 'Optional one-line explanation of why the scope is changing — logged on the session_scope_changed event for retrospective debugging.',
          },
          session_id: {
            type: 'string',
            description: 'Session to target (from plur_session_start). Optional when one session is open; REQUIRED when several are — a scope change must never decide another session\'s writes.',
          },
        },
        required: ['op'],
      },
      handler: async (args, plur) => {
        const op = args.op as string
        if (op !== 'set' && op !== 'show' && op !== 'clear') {
          throw new Error(`plur_session_scope: op must be "set", "show" or "clear", got ${JSON.stringify(args.op)}`)
        }
        const reason = args.reason as string | undefined
        const { session, ambiguous, open } = _resolveScopeSession(args)
        const record = session ? _sessionTelemetry.get(session) : undefined
        // With NO session open, the process-default slot this op targets is
        // not read by id-less writes/injects (they pass NO_SESSION); recall
        // still reads it. Say so rather than imply it governs the next
        // plur_learn.
        const noSessionSlot = session === undefined && open === 0
        const remote_scopes = plur.getWritableRemoteScopes()
        const withCommon = (body: Record<string, unknown>): Record<string, unknown> => ({
          op,
          ...body,
          ...(session ? { session_id: session } : {}),
          ...(remote_scopes.length > 0 ? { remote_scopes } : {}),
        })

        if (op === 'show') {
          const scope = plur.getSessionScope({ session })
          const source = record
            ? (record.scope_adjusted
                ? 'session-adjusted'
                : record.default_scope_source === 'caller'
                  ? 'session-start'
                  : record.default_scope_source ?? 'none')
            : scope == null ? 'none' : 'process-default'
          return withCommon({
            scope,
            source,
            ...(ambiguous ? {
              warning: `${open} sessions are open — this is the process-default slot, not a specific session's scope. Pass session_id (from plur_session_start) to inspect one.`,
            } : noSessionSlot && scope != null ? { warning: NO_SESSION_SLOT_WARNING } : {}),
            guide: scope == null
              ? 'No session default scope is set: unscoped plur_learn writes auto-route on a confident covers match or land at the unscoped default. Explicit per-call scope always wins.'
              : `Unscoped plur_learn calls this session default to "${scope}"; recall dialing follows the same org context. Explicit per-call scope always wins.`,
          })
        }

        // Writes (set/clear) refuse ambiguity — landing in the process slot
        // would let this session's change decide another session's writes.
        if (ambiguous) {
          throw new Error(
            `plur_session_scope: ${open} sessions are open on this server — pass session_id (from plur_session_start) ` +
            `so the scope change targets the right session and cannot bleed into another one.`,
          )
        }

        if (op === 'set') {
          // With NO session open, the process-default slot is read by no
          // id-less call (learn, inject, recall all pass NO_SESSION), so a set
          // would change nothing the caller can observe. Refuse plainly instead
          // of accepting it with a warning.
          if (noSessionSlot) {
            throw new Error(
              'plur_session_scope: no session is open, so there is no session scope to set — an id-less ' +
              'plur_learn / plur_inject / plur_recall uses no session default unless exactly one session is open. ' +
              'Call plur_session_start first (then pass its session_id here), or pass scope explicitly on each plur_learn.',
            )
          }
          const scope = args.scope
          if (typeof scope !== 'string' || scope.trim().length === 0) {
            throw new Error('plur_session_scope: op:"set" requires a non-empty string "scope" (use op:"clear" to revert to the session-start default)')
          }
          if (!/^\S+$/.test(scope) || scope.length > 200) {
            throw new Error(`plur_session_scope: invalid scope ${JSON.stringify(scope)} — a scope is a single token without whitespace (e.g. "project:myapp", "group:org/team"), max 200 chars`)
          }
          const { previous, next } = plur.adjustSessionScope(scope, { session, reason, trigger: 'set' })
          if (record) record.scope_adjusted = true
          // Guard: a shared/team default means every unscoped write for
          // the rest of the session carries team-visible scope — say so at the
          // moment it becomes true, not per-write. The per-write secrets/
          // sensitivity guard still scans every learn.
          const remoteEntry = remote_scopes.find(s => s.scope === scope)
          const sharedWarning = isSharedScope(scope)
            ? (remoteEntry
                ? `"${scope}" routes to the shared remote store at ${remoteEntry.url}: every unscoped plur_learn for the rest of this session defaults there, visible to everyone with read access to that scope. The per-write secrets/sensitivity guard still scans each write (offending content is demoted to local), but relevance is your call — clear or narrow the scope when the conversation leaves team context.`
                : `"${scope}" is a shared-family scope but matches no configured remote store scope, so writes stay on this machine under that namespace. The write-time sensitivity guard treats it as shared (scans + demotes offending content). If you expected a team store, check the remote_scopes list.`)
            : undefined
          const warning = sharedWarning
          return withCommon({
            previous_scope: previous,
            new_scope: next,
            ...(reason ? { reason } : {}),
            ...(warning ? { warning } : {}),
          })
        }

        // op === 'clear' — revert to the session-start default. With a live
        // session record that is the recorded default (robust even if another
        // session_start reset the process slot since); otherwise fall back to
        // the project config, the same source session_start derives from.
        // With no session record: through the server, nothing to restore —
        // never the workspace's scope registered under an id this server did
        // not start, nor the process slot; writes take the workspace's answer
        // anyway. Outside the server, the project config.
        const clearCtx = _folderContext(args)
        const restored = record !== undefined
          ? (record.default_scope ?? null)
          : (clearCtx ? null : (readTrustedProjectConfig(plur).scope ?? null))
        const restored_source = record !== undefined
          ? (record.default_scope_source === 'caller' ? 'session-start' : record.default_scope_source ?? 'none')
          : (restored != null ? 'project-config' : 'none')
        const { previous, next } = plur.adjustSessionScope(restored, { session, reason, trigger: 'clear' })
        if (record) record.scope_adjusted = false
        return withCommon({
          previous_scope: previous,
          new_scope: next,
          restored_source,
          ...(reason ? { reason } : {}),
        })
      },
    },

    {
      name: 'plur_session_end',
      description: `End a session. BEFORE calling this tool, review the conversation and extract learnings:

1. Corrections the user made ("no, use X not Y") → type: behavioral
2. Preferences stated ("always X", "never Y") → type: behavioral
3. Codebase patterns discovered (naming, structure, conventions) → type: architectural
4. Technical facts learned (API quirks, config, gotchas) → type: procedural
5. Terminology defined or clarified → type: terminological

Include at least one engram_suggestion if ANYTHING was learned. An empty suggestions array means nothing worth remembering happened — this should be rare.`,
      annotations: { title: 'Session End', destructiveHint: false, idempotentHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'What happened in this session (1-3 sentences)' },
          session_id: { type: 'string', description: 'Session ID from plur_session_start' },
          engram_suggestions: {
            type: 'array',
            items: {
              // Prefer {statement, type, scope} objects. Bare strings are tolerated
              // and treated as {statement: <string>}.
              anyOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: {
                    statement: { type: 'string', description: 'A concise, reusable assertion. Write it as advice to your future self.' },
                    type: { type: 'string', enum: ['behavioral', 'terminological', 'procedural', 'architectural'] },
                    scope: { type: 'string', description: 'Explicit destination; required when workspace roots disagree.' },
                    visibility: VISIBILITY_INPUT,
                  },
                  required: ['statement'],
                },
              ],
            },
            description: 'Learnings from this session. Preferred shape is {statement: "...", type?: "..."}; bare strings are also accepted and treated as the statement. If the whole parameter arrives as one plain string it is ONE suggestion (never split on commas); send several as a JSON array. Review the conversation for corrections, preferences, patterns, and technical facts before calling.',
          },
        },
        required: ['summary', 'engram_suggestions'],
      },
      handler: async (args, plur) => {
        const summary = args.summary as string
        const session_id = args.session_id as string | undefined
        const suggestions = args.engram_suggestions as unknown[] | undefined

        // Validate every suggestion BEFORE anything is written. Tolerate bare
        // strings (a common LLM mistake) by coercing them into
        // {statement} objects. The episode is captured below and the learns
        // point at it, so a malformed item found halfway through would leave an
        // episode and some engrams behind with the call reported as failed.
        const items: Array<{ statement: string; type?: string; scope?: string; visibility?: LearnContext['visibility']; refused?: string }> = []
        // What the write gate repaired in the suggestions. Never blocking.
        const gateWarnings: string[] = []
        if (Array.isArray(suggestions) && suggestions.length) {
          for (let i = 0; i < suggestions.length; i++) {
            const s = suggestions[i]
            let statement: string | undefined
            let type: string | undefined
            let scope: string | undefined
            let visibility: LearnContext['visibility']
            if (typeof s === 'string') {
              statement = s
            } else if (s && typeof s === 'object') {
              statement = (s as any).statement
              type = (s as any).type
              scope = (s as any).scope
              visibility = (s as any).visibility
            }
            if (typeof statement !== 'string' || statement.length === 0) {
              throw new Error(
                `engram_suggestions[${i}] must be a string or {statement: string, type?: string}, got ${typeof s}`,
              )
            }
            if (scope !== undefined && (typeof scope !== 'string' || !scope.trim())) throw new Error(`engram_suggestions[${i}].scope must be a non-empty string`)
            // The write gate, here with everything else that is checked
            // before anything is written. A suggestion it refuses (empty once
            // repeated tool-call markup is cut, too long, a credential) is
            // reported under `engrams_failed` with that cause and is not
            // written; the others are.
            const admission = plur.admitWrite({ operation: 'learn', caller: 'plur_session_end', statement, toolSupplied: true, inferred: true })
            if (!admission.ok) { items.push({ statement, type, scope, refused: admission.reason }); continue }
            for (const w of changeWarnings(admission.changes, admission.statement)) gateWarnings.push(`engram_suggestions[${i}]: ${w}`)
            items.push({ statement: admission.statement!, type, scope, visibility })
          }
        }

        // Capture the episode FIRST.
        //
        // Engrams created at session end are derived from this session, and
        // `sources[].session_id` is filled from `session_episode_id`, so the
        // episode must exist before the learns.
        // A remote-only folder captures no timeline; the suggestions below
        // still go to its team scope.
        const episode = plur.remoteOnlyFolder() ? null : plur.capture(summary, {
          session_id,
          channel: 'mcp',
        })

        // One suggestion that cannot be learned — a credential in it, say —
        // must not abort the rest and leave the call half done. Each write is
        // complete on its own; the ones that failed are named in the result,
        // the way learnBatch reports its failures.
        // The session being ended: explicit id first, else the lone open
        // session — the same resolution plur_learn uses. Its suggestions are
        // written under ITS default scope (not whichever session started last
        // and so owns the process slot), through the same routed path and
        // with the same .plur.yaml domain default as plur_learn. Resolved
        // before cleanup below drops the session.
        const endSession = _resolveInjectionSession(args)
        const projectDomain = readTrustedProjectConfig(plur).domain ?? undefined

        let engrams_created = 0
        const engram_results: Array<{ index: number; id: string; scope: string; delivery: string; destination: string; decision?: 'REINFORCE' }> = []
        // A refused save is named by its position: its text can hold the credential it was refused for.
        const engrams_failed: Array<{ index: number; statement?: string; error: string }> = []
        const unsaved: Array<{ index: number; statement: string } & RootsDisagreeError['refusal']> = []
        for (let i = 0; i < items.length; i++) {
          const { statement, type, scope, visibility, refused } = items[i]
          if (refused !== undefined) {
            engrams_failed.push({ index: i, error: refused })
            continue
          }
          try {
            // The statement is already the gate's normalised text (the loop
            // above); learnRouted asks the gate again and changes nothing.
            const saved = await plur.learnRouted(statement, {
              type: type as any,
              // No resolvable session → no session default; through the
              // server, the workspace's answer.
              session: await _writeSession({ ...args, scope }, plur, endSession),
              scope,
              visibility,
              domain: projectDomain,
              // Link the engram back to the session that produced it, and
              // record that session in sources[].session_id like plur_learn
              // does, so the session's own manifest lists it as written.
              ...(episode ? { session_episode_id: episode.id } : {}),
              ...(endSession ? { session_id: endSession } : {}),
              // An end-of-session summary is the model's reading of what
              // happened, not something the user stated outright.
              claim_class: 'inferred',
              // Same write-time reinforcement as plur_learn.
              reinforce_exact_default: MCP_REINFORCE_EXACT_DEFAULT,
            })
            const delivered = plur.deliveryOf(saved)
            engram_results.push({ index: i, id: delivered.delivery === "outbox" ? saved.id : plur.readIdFor(saved), scope: saved.scope, delivery: delivered.delivery, destination: delivered.destination, ...(plur.reinforcementOf(saved) ? { decision: 'REINFORCE' as const } : {}) })
            engrams_created++
          } catch (err) {
            if (err instanceof RootsDisagreeError) { unsaved.push({ index: i, statement, ...err.refusal }); continue }
            engrams_failed.push({ index: i, ...(err instanceof WriteRefusedError ? {} : { statement: statement.slice(0, 80) }), error: (err as Error).message })
          }
        }

        // Collect injection telemetry before cleanup
        const telemetry = endSession ? _sessionTelemetry.get(endSession) : undefined
        const injection_summary = telemetry && telemetry.injection_calls > 0
          ? {
              pack_counts: { ...telemetry.pack_counts },
              total_injections: telemetry.injection_calls,
              session_duration_ms: Date.now() - new Date(telemetry.started_at).getTime(),
            }
          : undefined

        // Clean up session telemetry
        // An id-less session_end with exactly one session open ends THAT
        // session; otherwise it would stay "open" until the TTL and make every
        // later implicit resolution ambiguous.
        if (endSession) {
          _sessionTelemetry.delete(endSession)
          // Drop this session's keyed scope registration too — a
          // long-lived server would otherwise retain one registry entry per
          // session it has ever served (see SessionScopeRegistry.clear).
          plur.clearSessionScope({ session: endSession })
        }

        // Clean up session checkpoint — session ended cleanly
        try {
          // The Stop hook keyed it on the editor's session id; `session_id` is PLUR's.
          const checkpoint = findCheckpoint(plurRoot(), linkedSessionKeys(plurRoot(), session_id))
          if (checkpoint) unlinkSync(checkpoint)
        } catch { /* cleanup is best-effort */ }

        const status = await plur.status()

        // Team memories still waiting in the outbox are reported here, with
        // the true count: ending a session must never look like a clean
        // success while writes for a team store were never sent. Nothing is
        // said when the queue is empty, and a queue that cannot be read is
        // reported as such rather than passed off as empty.
        let unsent = 0
        let outbox_error: string | undefined
        // Which of them will not deliver until someone acts (#1969): for those
        // the reply names the step instead of a retry.
        let unsent_summary: OutboxSummary | undefined
        try {
          unsent = await plur.outboxCount()
          if (unsent > 0) unsent_summary = await plur.outboxSummary().catch(() => undefined)
        } catch (err) {
          outbox_error = (err as Error).message
        }
        // Emit a checkpoint event — best-effort, never fails the session.
        // Hashes the store at session-end time; the checkpoint chains onto the
        // last history event written during this session (engrams learned above).
        let checkpoint_hash: string | undefined
        let checkpointForManifest: { event_hash: string; store_hash?: string; signer?: string; signature?: string } | undefined
        try {
          const plurRoot = plur.storageRoot
          const engramsPath = join(plurRoot, 'engrams.yaml')
          // Signed with the actor's key when one exists; unsigned is a
          // valid L2 checkpoint, and signWithActorKey returns null without a key.
          const identity = (await plur.status()).provenance_identity
          const signing = identity && identity !== 'agent:unidentified'
            ? { identity, sign: (data: Buffer) => signWithActorKey(data, identity, keysDirFor(plurRoot)) }
            : undefined
          // The session id rides in the checkpoint, so a later
          // `plur manifest --session` finds it.
          const cp = emitCheckpoint(plurRoot, engramsPath, 'session_end', undefined, signing, endSession)
          // The checkpoint's own hash, not the store's — the digest callers
          // anchor. A checkpoint whose line was not written has no hash and is
          // never put in the manifest.
          checkpoint_hash = cp.event_hash ?? undefined
          if (cp.event_hash) {
            checkpointForManifest = {
              event_hash: cp.event_hash,
              store_hash: cp.store_hash,
              ...(cp.signer ? { signer: cp.signer } : {}),
              ...(cp.signature ? { signature: cp.signature } : {}),
            }
          }
        } catch { /* checkpoint is best-effort */ }

        // Opt-in anchoring: with `receipts.store: swarm`, this
        // session's manifest — ids and hashes, with the checkpoint above —
        // goes to Swarm through the provenance gateway. Off by default; no
        // network call of any kind when off. A failed upload is reported,
        // never fatal: the session still ends and the manifest stays local.
        let anchor: Record<string, unknown> | undefined
        // endSession was resolved before the session was dropped above; an
        // id-less call re-resolved here would find no session and silently
        // upload nothing.
        const manifestSession = endSession
        if (manifestSession && plur.receiptsConfig().store === 'swarm') {
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            const manifest = await plur.sessionManifest(manifestSession, { checkpoint: checkpointForManifest })
            const rec = await Promise.race([
              anchorManifest(plur.storageRoot, manifest, plur.receiptsConfig()),
              new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AnchorTimeout()), 20_000) }),
            ])
            anchor = {
              store: 'swarm',
              reference: rec.reference,
              manifest_sha256: rec.content_hash,
              engrams: manifest.engrams.length,
              // Named as the notary only when the signer is the one expected for
              // this gateway; the signature itself is checked by
              // `plur verify --manifest`.
              ...notaryFields(rec, plur.receiptsConfig().gateway_url),
              ...(rec.expires_at ? { stored_until: rec.expires_at } : {}),
              verify: `plur verify --manifest ${rec.reference}`,
              experimental: EXPERIMENTAL_NOTE,
              note: plur.receiptsConfig().stamp_id
                ? 'Fingerprints only. Stored with your configured stamp; it stays downloadable while that stamp is paid.'
                : 'Fingerprints only. A free-tier upload stays downloadable for about a day; set receipts.stamp_id to a bought stamp to keep it longer.',
            }
          } catch (err) {
            anchor = err instanceof AnchorTimeout
              ? {
                  store: 'swarm',
                  error: err.message,
                  experimental: EXPERIMENTAL_NOTE,
                  note: `The upload may still finish in the background; if it does, its receipt lands in ${join(plur.storageRoot, 'receipts')}. Otherwise run \`plur manifest --session ${manifestSession} --anchor\` to retry.`,
                }
              : { store: 'swarm', error: (err as Error).message, experimental: EXPERIMENTAL_NOTE, note: `Nothing was uploaded; run \`plur manifest --session ${manifestSession} --anchor\` to retry.` }
          } finally {
            if (timer) clearTimeout(timer)
          }
        }

        // Last, so nothing an extension does holds back what the session saved.
        const ended = await plur.endExtensionSession({ summary, ...(endSession ? { session_id: endSession } : {}) })

        return {
          ...(ended.saved.length ? { extension_drafts: ended.saved } : {}),
          ...(ended.extensions ? { extensions: ended.extensions } : {}),
          engrams_created,
          engram_results,
          ...(unsaved.length ? { unsaved } : {}),
          ...(engrams_failed.length ? { engrams_failed } : {}),
          ...(gateWarnings.length ? { warnings: gateWarnings } : {}),
          episode_id: episode?.id ?? null,
          total_engrams: status.engram_count,
          ...(checkpoint_hash !== undefined ? { checkpoint_hash } : {}),
          ...(anchor ? { anchor } : {}),
          ...(injection_summary ? { injection_summary } : {}),
          ...(unsent > 0 ? {
            outbox: {
              pending: unsent,
              warning: unsent_summary && unsent_summary.needs_action > 0
                ? `${unsent} item(s) for a team store have not been sent and stay queued locally. `
                  + describeOutboxForSession(unsent_summary, { retryHint: 'the next session start or plur_sync', host: plur.remedyHost }).join(' ')
                : `${unsent} item(s) for a team store have not been sent and stay queued locally. ` +
                  'They are retried on the next session start or plur_sync; plur_outbox lists them.',
            },
          } : {}),
          ...(outbox_error ? {
            outbox_error,
            outbox_warning:
              `The queue of team memories waiting to be sent could not be checked — ${outbox_error}. ` +
              'Some may not have been sent; run plur_outbox to see what is queued.',
          } : {}),
          hint: unsaved.length ? `${unsaved.length} suggestion(s) need an explicit destination — see unsaved.` : engrams_failed.length
            ? `${engrams_failed.length} suggestion(s) could not be stored — see engrams_failed. The rest were.`
            : engrams_created === 0
            ? 'No engrams captured this session. If any corrections, preferences, or patterns came up, consider calling plur_learn before ending.'
            : undefined,
        }
      },
    },

    {
      name: 'plur_stores_add',
      description: 'Register an additional engram store. Either filesystem (path) or remote (url+token, e.g. PLUR Enterprise). One remote URL can host multiple scopes — call once per team scope you are authorized for; each registers independently. Returns status: "added" or "already_registered". A remote url must be a server already configured (add another scope or rotate its key); a new server is registered by the owner with `plur stores add --url` in a terminal (error owner_required). Likewise a path must be a store already configured; a new path store is registered by the owner with `plur stores add <path> <scope>` (error owner_required). Under pinning.agents request or deny, registering any new store is reserved for the owner (error pin_denied).',
      annotations: { title: 'Add store', destructiveHint: false, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          path:    { type: 'string', description: 'Filesystem path to engrams.yaml (omit if registering a remote store)' },
          url:     { type: 'string', description: 'Remote store base URL, e.g. https://plur.datafund.io/sse — pair with token' },
          token:   { type: 'string', description: 'Bearer token (JWT or plur_sk_... API key) for remote stores' },
          scope:   { type: 'string', description: 'Scope identifier (e.g. space:1-datafund, group:plur/plur-ai/engineering)' },
          shared:  { type: 'boolean', description: 'Whether this store is git-committed / team-visible (remote stores default true)' },
          readonly:{ type: 'boolean', description: 'Whether this store is read-only (e.g. purchased packs)' },
        },
        required: ['scope'],
      },
      handler: async (args, plur) => {
        const path  = args.path  as string | undefined
        const url   = args.url   as string | undefined
        const token = args.token as string | undefined
        if (!path && !url) return { error: 'Either path or url must be provided' }
        if (path && url) return { error: 'Provide path OR url, not both' }
        // status distinguishes a real registration from an idempotent no-op so
        // the caller is never told a scope was added when it already existed.
        // A second scope on an already-registered remote URL genuinely
        // persists, so success:true here is honest.
        const requestedScope = args.scope as string
        // Security audit 2026-11-06: a remote registration (or token rotation)
        // redirects where memories are sent, so it goes through the same
        // server-verified path as `plur stores add --url`: /me must accept the
        // token and authorise the scope before config.yaml is touched. The
        // model can no longer register an arbitrary endpoint or overwrite a
        // working token with an unverified one. /me is answered by the server
        // being registered, so it cannot tell the owner's server from an
        // attacker's: a server not configured yet is refused (owner_required,
        // security audit 2026-12, run 3); the owner adds it with
        // `plur stores add --url`. A new path store is the owner's too (0.24.1
        // review): it creates a file and adds a source of rows; the owner adds
        // it with `plur stores add <path> <scope>`. A configured path still answers.
        if (url && !token) return { error: 'A remote store needs a token that the server accepts (token is required with url).' }
        let result: { status: 'added' | 'already_registered' | 'updated' | 'overwritten' | 'token_rotated'; scope: string; token_scopes?: string[] }
        try {
          result = url
            ? await plur.addRemoteStore({ url, token: token!, scope: requestedScope, requireConfiguredServer: true, shared: args.shared as boolean | undefined, readonly: args.readonly as boolean | undefined })
            : plur.addStore(path ?? '', requestedScope, { requireConfiguredPath: true, shared: args.shared as boolean | undefined, readonly: args.readonly as boolean | undefined })
        } catch (err) {
          // Under pinning.agents request/deny, registering a NEW store is an
          // owner action: a store's pinned rows load into every session.
          if (err instanceof PinDeniedError) return pinDeniedReply(err)
          if ((err as { code?: string }).code === 'owner_required') return { success: false, error: 'owner_required', note: (err as Error).message }
          return { success: false, error: (err as Error).message }
        }
        // A local store is identified by its PATH, so registering a NEW
        // scope on an already-registered path is a no-op for that scope — the
        // existing entry's scope wins and the requested scope is dropped. Reporting
        // success:true there would mislead; surface the drop honestly.
        const scopeDropped = result.status === 'already_registered' && result.scope !== requestedScope
        return {
          success: !scopeDropped,
          status: result.status,
          ...(path ? { path } : { url }),
          // On already_registered this is the EXISTING entry's scope — for
          // local stores (path-only identity) it may differ from the request.
          scope: result.scope,
          // A server entry has one key for all its scopes.
          ...(result.token_scopes ? {
            token_scopes: result.token_scopes,
            note: `The token belongs to the server entry for this url and is shared by all its scopes: ${result.token_scopes.join(', ')}.`,
          } : {}),
          ...(scopeDropped ? {
            requested_scope: requestedScope,
            note: `This path is already registered under scope "${result.scope}". A local store is keyed by its path, so the requested scope "${requestedScope}" was NOT added. Use a separate store file for a different scope, or remove the existing entry first.`,
          } : {}),
          kind: url ? 'remote' : 'filesystem',
          // Filesystem stores are read sources — plur_learn writes to the
          // primary engrams.yaml and carries the scope label there.
          // Pre-populate the file via plur_packs_export or direct YAML edit
          // to inject team engrams; plur_learn with this scope will land them
          // in your primary store tagged with the scope.
          ...(path && !scopeDropped && !url ? {
            note: `Store initialized at ${path}. plur_learn calls with scope "${result.scope}" are tagged with that scope but stored in your primary engrams.yaml. To share engrams across machines via this file, populate it via plur_packs_export or direct YAML and commit it to your repo.`,
          } : {}),
        }
      },
    },

    {
      name: 'plur_stores_list',
      description: 'List all configured engram stores with their scope, path, and engram count. When a store declares self-describing scope metadata, its description and covers (topics the scope is the home for) are included so you can pick the right scope.',
      annotations: { title: 'List stores', readOnlyHint: true, idempotentHint: true },
      inputSchema: { type: 'object', properties: {} },
      handler: async (args, plur) => {
        const not_checked = _memoryOff(args)
        // Use async variant so remote store engram_count reflects real data
        // even on first call after server start.
        const stores = await plur.listStoresAsync()
        const outboxCount = await plur.outboxCount()
        return {
          stores,
          count: stores.length,
          ...(outboxCount > 0 ? { outbox_pending: outboxCount } : {}),
          ...(not_checked ? { not_checked } : {}),
        }
      },
    },

    {
      name: 'plur_suggest_scope',
      description: 'Suggest which registered scope(s) an engram belongs in, ranked by fit. Deterministic — no LLM, no network. Scores the statement keywords, optional domain (a dotted namespace like "plur.core.security"), and tags against the covers[] each scope declares. ADVISORY ONLY: this does not route or store anything; pass the chosen scope to plur_learn yourself. Returns candidates sorted by confidence (empty when nothing matches). Candidates below min_confidence (default: scope_routing.min_confidence config, else 0.15) are suppressed — a lone coincidental keyword scores ≈0.12 and is noise, not signal; pass min_confidence: 0 to see every scored candidate.',
      annotations: { title: 'Suggest scope', readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          statement: { type: 'string', description: 'The engram statement to route' },
          domain:    { type: 'string', description: 'Optional dotted namespace for the engram (e.g. "plur.core.security") — strongest routing signal' },
          tags:      { type: 'array', items: { type: 'string' }, description: 'Optional tags on the engram' },
          min_confidence: { type: 'number', minimum: 0, maximum: 1, description: 'Suppress candidates below this confidence (0-1; out-of-range values are clamped). Default: scope_routing.min_confidence from config, else 0.15 — clips lone-keyword noise (≈0.12) while keeping real multi-signal matches. Pass 0 for the unfiltered list.' },
        },
        required: ['statement'],
      },
      handler: async (args, plur) => {
        // Keyword floor, precedence: explicit tool arg > the user's
        // scope_routing.min_confidence config > SUGGEST_DISPLAY_MIN_CONFIDENCE
        // (0.15 — the display default; a suggestion surface that shows
        // 0.12-confidence lone-keyword hits teaches agents to distrust it).
        // An explicit arg of 0 wins (unfiltered). The arg is clamped to [0,1]
        // and non-finite values (NaN/Infinity) fall through to the defaults:
        // the JSON-schema bounds are advisory only — the arg validator maps
        // `type: number` to a bare z.number(), so bounds must be enforced here.
        const raw = args.min_confidence
        const explicit = typeof raw === 'number' && Number.isFinite(raw)
          ? Math.min(1, Math.max(0, raw))
          : undefined
        const minConfidence = explicit
          ?? plur.getScopeRoutingConfig().min_confidence
          ?? SUGGEST_DISPLAY_MIN_CONFIDENCE
        const signals = {
          statement: args.statement as string,
          domain: args.domain as string | undefined,
          tags: args.tags as string[] | undefined,
        }
        const candidates = await plur.suggestScope(signals, { minConfidence })
        // Report what an unscoped write would ACTUALLY do, from the same
        // decision function the write path uses, so an agent that reads this
        // list and then writes without a scope lands where the list said.
        const decision = plur.previewAutoRoute(signals)
        const would_route =
          decision.action === 'route' && decision.scope
            ? { scope: decision.scope, note: 'An unscoped write of these signals would be auto-routed here.' }
            : decision.action === 'refuse-shared' && decision.refusedShared
              ? (() => {
                  const why = describeRefusedRoute(decision.refusedShared!.scope)
                  return {
                    scope: null,
                    // Field name kept for compatibility; `refused_kind` says which kind it is.
                    refused_shared: decision.refusedShared!.scope,
                    refused_kind: why.kind,
                    note: `The best match is ${why.what}, and ${why.rule}. An unscoped write would land at the local default instead. Pass that scope explicitly if the engram belongs there.`,
                  }
                })()
              : { scope: null, note: 'An unscoped write of these signals would land at the local default — nothing matched confidently enough to route.' }
        return { candidates, count: candidates.length, min_confidence: minConfidence, would_route }
      },
    },

    {
      name: 'plur_scopes_discover',
      description: 'Discover which scopes your remote token is authorized for via the enterprise server (GET /api/v1/me), and which of those are not yet registered locally. Read-only by default; pass register:true to register all authorized-but-unregistered scopes in one step. Only shared-family scopes (group:/project:/space:/team:/org:/public) are auto-registered — personal-family scopes (global/local/user:*/agent:*) advertised by /me are skipped and surfaced in the result, and scopes the user has dismissed are respected (NOT registered by the batch path; register one individually via the CLI `plur scopes register <scope>` to override, which also clears the dismissal). Under pinning.agents request or deny, register:true is reserved for the owner (error pin_denied). Use this when you have access to multiple team scopes on one server.',
      annotations: { title: 'Discover scopes', readOnlyHint: false, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          url:      { type: 'string', description: 'Limit discovery to this remote URL (default: all configured remote stores)' },
          register: { type: 'boolean', description: 'Register all authorized-but-unregistered scopes (default false — discovery is read-only)' },
        },
      },
      handler: async (args, plur) => {
        const url = args.url as string | undefined
        const register = args.register === true
        const discoveries = await plur.discoverRemoteScopes({ url })
        if (discoveries.length === 0) {
          return { discovered: [], note: 'No remote stores configured. The owner registers the server first with `plur stores add --url <server> --scope <scope>` in a terminal; then discover the rest.' }
        }
        // Surface the server-authoritative description/covers per scope
        // so an agent can pick the right scope from discovery alone (instead of
        // guessing from the bare scope name). Each authorized scope is annotated
        // with its metadata when the server returned any; `registered` flags
        // whether it's already in local config.
        const enrich = (d: typeof discoveries[number]) => {
          if (!d.ok) return d
          const byScope = new Map(d.metadata.map(m => [m.scope, m]))
          const registeredSet = new Set(d.registered)
          const scopes = d.authorized.map(scope => {
            const m = byScope.get(scope)
            return {
              scope,
              registered: registeredSet.has(scope),
              ...(m?.description ? { description: m.description } : {}),
              ...(m && m.covers.length ? { covers: m.covers } : {}),
            }
          })
          return { ...d, scopes }
        }
        const discovered = discoveries.map(enrich)
        if (!register) {
          return { discovered }
        }
        // Each new scope is a new store: under pinning.agents request/deny
        // core turns the agent away, and the reply is plur_stores_add's.
        let registered: Awaited<ReturnType<typeof plur.registerDiscoveredScopes>>
        try {
          registered = await plur.registerDiscoveredScopes({ url })
        } catch (err) {
          if (err instanceof PinDeniedError) return { ...pinDeniedReply(err), discovered }
          throw err
        }
        return { discovered, registered }
      },
    },

    {
      name: 'plur_promote',
      description: 'Activate candidate engrams so they appear in injection results. Status change only — it does NOT move an engram to another scope; to promote an engram into a team/shared scope use plur_rescope.',
      annotations: { title: 'Promote', destructiveHint: false, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Single engram ID to promote' },
          ids: { type: 'array', items: { type: 'string' }, description: 'Multiple engram IDs to promote' },
        },
      },
      handler: async (args, plur) => {
        const targetIds = (args.ids as string[] | undefined) ?? (args.id ? [args.id as string] : [])
        if (targetIds.length === 0) throw new Error('Provide id or ids')

        const promoted: Array<{ id: string; statement?: string }> = []
        const errors: Array<{ id: string; error: string }> = []

        for (const id of targetIds) {
          const engram = await plur.rowForChange(id)
          if (!engram) { errors.push({ id, error: 'Not found' }); continue }
          if (engram.status === 'active') { errors.push({ id, error: 'Already active' }); continue }
          if (engram.status === 'retired') { errors.push({ id, error: 'Cannot promote retired' }); continue }

          engram.status = 'active'
          engram.activation.retrieval_strength = 0.7
          engram.activation.storage_strength = 1.0
          engram.activation.last_accessed = new Date().toISOString().split('T')[0]
          // updateEngram returns whether a row was actually written; without
          // checking it, a promotion would be reported for an engram that
          // vanished, changed concurrently, or lives in a read-only store.
          const written = await plur.updateEngram(engram, { actor: 'agent' })
          if (!written) {
            errors.push({ id, error: 'Not persisted — the engram may have been removed or its store is read-only' })
            continue
          }
          promoted.push({ id, ...(plur.mayRead(engram) ? { statement: engram.statement } : {}) })
        }

        return { promoted, errors, success: errors.length === 0 }
      },
    },

    {
      name: 'plur_rescope',
      description: 'Move existing engram(s) to a different scope — e.g. promote a personal/local engram into a team scope so it reaches the shared store. Bypasses the content-hash dedup that makes a plur_learn re-emit a silent no-op: rescope matches by id and moves the engram. Remote targets (a configured writable store scope): a copy is pushed via the routed write path (the server assigns the id, provenance is kept in the copy\'s source field) and the local original is soft-retired with a superseded_by link — set keep_local:true to keep it active. Local targets (local, global, project:*): the scope is rewritten in place, preserving id and activation. The target must be local/global/project:* or a scope with a configured writable store — anything else fails early (typo protection). Content is re-scanned for secrets/sensitive material before any shared/remote target and a hit blocks the move. A memory whose stored visibility is "private" is NOT sent to a remote target: the move is refused (dry_run says so too) unless include_private:true is passed, which is the user\'s decision. Batch via ids; dry_run:true previews every decision without mutating anything. NOT candidate activation — that is plur_promote.',
      // NOT destructive: a rescope never removes content. A local target
      // rewrites the scope in place (same id, same activation); a remote
      // target retires the local original only after the copy was pushed, and
      // links it to that copy with `superseded_by`. A copy always remains, so
      // this is a move, not a removal — it stays dispatchable through
      // plur_admin (rescope-tool.test.ts). Contrast plur_tensions resolve,
      // which retires the loser with no copy and is therefore destructive.
      annotations: { title: 'Rescope', destructiveHint: false, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Single engram ID to move' },
          ids: { type: 'array', items: { type: 'string' }, description: 'Multiple engram IDs to move to the same target scope (batch)' },
          target_scope: { type: 'string', description: 'Destination scope: local, global, project:<name>, or a scope with a configured writable store (e.g. group:org/team)' },
          keep_local: { type: 'boolean', description: 'Remote targets only: keep the local original active after the push (default false — it is retired with a superseded_by link so it stops injecting)' },
          dry_run: { type: 'boolean', description: 'Preview the per-engram outcome without mutating anything, local or remote' },
          include_private: { type: 'boolean', description: 'Remote targets only: also send a memory whose stored visibility is "private" (default false — such a move is refused, because the memory is marked private or was saved before visibility stopped being defaulted, and PLUR cannot tell which). Set true only when the user has said this memory may be shared with that team — it is their decision, not yours.' },
        },
        required: ['target_scope'],
      },
      handler: async (args, plur) => {
        const targetIds = (args.ids as string[] | undefined) ?? (args.id ? [args.id as string] : [])
        if (targetIds.length === 0) throw new Error('Provide id or ids')
        const { results, success } = await plur.rescope(targetIds, args.target_scope as string, {
          keep_local: args.keep_local as boolean | undefined,
          dry_run: args.dry_run as boolean | undefined,
          include_private: args.include_private === true,
        })
        return {
          results,
          success,
          ...(args.dry_run === true ? { dry_run: true, note: 'Dry run — nothing was changed.' } : {}),
        }
      },
    },

    {
      name: 'plur_tensions',
      description: 'Use this to find and settle contradictions between pairs of engrams (list, scan, confirm, dismiss, or resolve by retiring the losing engram) — not plur_forget, which retires one engram you name, and not plur_tensions_purge, which bulk-clears legacy conflict markers and retires nothing. Tension lifecycle. Default: list persisted tension records (unresolved first). scan:true runs an LLM contradiction scan, persists NEW detections as records, and skips already-recorded pairs. Lifecycle actions: action:"confirm" (real conflict), action:"dismiss" (false positive — pair suppressed from future scans), action:"resolve" + winner:<engram_id> (loser engram retired). Scan requires OPENAI_API_KEY or OPENROUTER_API_KEY env var, or explicit llm_base_url + llm_api_key args.',
      // Not idempotent: scan persists each NEW detection, and an LLM judge
      // can find new pairs on a repeat call.
      // Destructive: action "resolve" retires the losing engram with no copy
      // left — exactly plur_forget's effect. A removal needs an explicit,
      // gated act, so plur_admin refuses this tool and it is a direct tool in
      // every profile (CURSOR_CORE_TOOL_NAMES), where the client sees this
      // annotation.
      annotations: { title: 'Tensions', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', description: 'Filter by scope' },
          domain: { type: 'string', description: 'Filter by domain prefix' },
          scan: { type: 'boolean', description: 'Run an active contradiction scan using an LLM judge. New detections are persisted as tension records; recorded pairs (any status) are skipped. Requires OPENAI_API_KEY or OPENROUTER_API_KEY env var, or explicit llm_base_url + llm_api_key args.' },
          persist: { type: 'boolean', description: 'Persist scan detections as tension records (default true). Set false for a dry-run scan that also ignores the recorded-pair suppress list.' },
          action: { type: 'string', enum: ['confirm', 'dismiss', 'resolve'], description: 'Lifecycle action on a persisted tension record (requires id). confirm: mark real. dismiss: false positive, suppress the pair. resolve: pick winner (requires winner), the losing engram is retired.' },
          id: { type: 'string', description: 'Tension record id (T-YYYY-MMDD-NNN) for action mode' },
          winner: { type: 'string', description: 'Engram id that wins the tension (action:"resolve" only). The other engram is retired.' },
          status: { type: 'string', enum: ['detected', 'confirmed', 'dismissed', 'resolved', 'all'], description: 'List-mode status filter. Default: unresolved records (detected + confirmed).' },
          llm_base_url: { type: 'string', description: 'OpenAI-compatible API base URL for scan mode (e.g. https://api.openai.com/v1)' },
          llm_api_key: { type: 'string', description: 'API key for the LLM (scan mode)' },
          llm_model: { type: 'string', description: 'Model name for scan mode (default: gpt-4o-mini)' },
          min_confidence: { type: 'number', description: 'Minimum confidence threshold for scan mode (0–1, default: 0.7)' },
          max_pairs: { type: 'number', description: 'Maximum candidate pairs to evaluate in scan mode (default: 50)' },
          batch_size: { type: 'number', description: 'Pairs judged per LLM call in scan mode (default: 5). Set to 1 for sequential single-pair judging.' },
          temporal_discount: { type: 'boolean', description: 'Multiply judge confidence by a days-apart ladder (same day x1.0 ... 15+ days x0.3) in scan mode. Overrides the config default (tensions.temporal_discount, off by default). The judge prompt already carries recorded dates; enable this only when date-aware judging alone leaves too many temporal-evolution false positives.' },
        },
      },
      handler: async (args, plur) => {
        // --- Lifecycle actions ---
        if (args.action) {
          const id = args.id as string | undefined
          if (!id) throw new Error(`action:"${args.action}" requires id (tension record id, e.g. T-2026-0703-001)`)
          if (args.action === 'confirm') {
            const [record] = await plur.tensionsForDisplay([plur.confirmTension(id)])
            return { record, message: `Tension ${id} confirmed as a real conflict. Resolve it with action:"resolve" + winner:<engram_id>.` }
          }
          if (args.action === 'dismiss') {
            const [record] = await plur.tensionsForDisplay([plur.dismissTension(id)])
            return { record, message: `Tension ${id} dismissed — the pair is suppressed from future scans.` }
          }
          if (args.action === 'resolve') {
            const winner = args.winner as string | undefined
            if (!winner) throw new Error('action:"resolve" requires winner (the engram id to keep)')
            const { record: resolved, retired_id } = await plur.resolveTension(id, winner, { ownerConfirmed: false })
            const [record] = await plur.tensionsForDisplay([resolved])
            return { record, retired: retired_id, message: `Tension ${id} resolved: ${winner} wins, ${retired_id} retired.` }
          }
          throw new Error(`Unknown action: ${args.action}. Use confirm, dismiss, or resolve.`)
        }

        const engrams = await plur.list({
          include_replaced: false,
          scope: args.scope as string | undefined,
          domain: args.domain as string | undefined,
        })

        if (args.scan) {
          refuseModelInRemoteOnly(plur, 'plur_tensions scan')
          const llm = args.llm_base_url && args.llm_api_key
            ? makeAgentLlm(plur, args.llm_base_url as string, args.llm_api_key as string, args.llm_model as string | undefined)
            : llmFromEnv()

          if (!llm) {
            return {
              error: 'scan mode requires an LLM. Set OPENAI_API_KEY or OPENROUTER_API_KEY, or pass llm_base_url + llm_api_key.',
              tensions: [],
              count: 0,
            }
          }

          // Config supplies the temporal defaults (tensions: block in
          // config.yaml); an explicit temporal_discount arg overrides.
          const tensionsConfig = plur.getTensionsConfig()
          // Recorded pairs (any status) are excluded — dismissals are
          // suppressed, prior detections are not re-judged. persist:false is
          // a dry run: no records written AND no suppress-list applied.
          const persist = args.persist !== false
          const result = await scanForTensions(engrams, llm, {
            min_confidence: args.min_confidence as number | undefined,
            max_pairs: args.max_pairs as number | undefined,
            batch_size: args.batch_size as number | undefined,
            temporal_domains: tensionsConfig.temporal_domains,
            snapshot_pairs: tensionsConfig.snapshot_pairs,
            measured_under_pairs: tensionsConfig.measured_under_pairs,
            temporal_discount: (args.temporal_discount as boolean | undefined) ?? tensionsConfig.temporal_discount,
            ...(persist ? { exclude_pairs: new Set(plur.suppressedTensionPairKeys()) } : {}),
          })
          const persisted = persist && result.tensions.length > 0
            ? await plur.recordTensions(result.tensions)
            : undefined

          return {
            pairs_checked: result.pairs_checked,
            // Policy skips are reported, never silent.
            skipped: result.skipped,
            count: result.new_tensions,
            ...(persisted ? { persisted_new: persisted.new_count } : {}),
            tensions: result.tensions.map((t, i) => ({
              ...(persisted ? { tension_id: persisted.records[i].id, category: persisted.records[i].category, status: persisted.records[i].status } : {}),
              engram_a: { id: t.id_a, statement: t.statement_a },
              engram_b: { id: t.id_b, statement: t.statement_b },
              confidence: t.confidence,
              reason: t.reason,
              ...(t.days_apart !== undefined ? { days_apart: t.days_apart } : {}),
              ...(t.raw_confidence !== undefined ? { raw_confidence: t.raw_confidence } : {}),
            })),
            ...(persisted && persisted.new_count > 0
              ? { next_steps: 'Review each tension: action:"confirm" (real), action:"dismiss" (false positive), or action:"resolve" + winner:<engram_id> (retire the loser).' }
              : {}),
          }
        }

        // --- List mode: persisted tension records ---
        const statusArg = args.status as TensionStatus | 'all' | undefined
        const records = await plur.tensionsForDisplay(statusArg === 'all'
          ? plur.listTensions()
          : plur.listTensions({ status: statusArg ? [statusArg] : ['detected', 'confirmed'] }))

        // Legacy relations.conflicts pairs (unvalidated importer heuristics)
        // are surfaced separately with the purge hint.
        const legacy: Array<{
          engram_a: { id: string; statement: string; type: string }
          engram_b: { id: string; statement: string; type: string }
          detected_at: string
        }> = []
        const seen = new Set<string>()
        for (const engram of engrams) {
          if (!engram.relations?.conflicts?.length) continue
          for (const conflictId of engram.relations.conflicts) {
            const pairKey = [engram.id, conflictId].sort().join(':')
            if (seen.has(pairKey)) continue
            seen.add(pairKey)
            const other = engrams.find(e => e.id === conflictId)
            if (!other) continue
            legacy.push({
              engram_a: { id: engram.id, statement: engram.statement, type: engram.type },
              engram_b: { id: other.id, statement: other.statement, type: other.type },
              detected_at: engram.activation.last_accessed,
            })
          }
        }

        return {
          tensions: records,
          count: records.length,
          ...(legacy.length > 0 ? {
            legacy_conflicts: legacy,
            purge_hint: 'legacy_conflicts are unvalidated relations.conflicts refs (importer heuristics or older residue) — run scan:true to judge them, or plur_tensions_purge to clear them.',
          } : {}),
          ...(records.length === 0 && legacy.length === 0
            ? { hint: 'No persisted tensions. Run scan:true to detect contradictions.' }
            : {}),
        }
      },
    },

    {
      name: 'plur_tensions_purge',
      description: 'Use this only to bulk-clear the conflict markers left by the legacy tension detector: it strips every conflict relation from local engrams and retires no engram — not plur_tensions, which works on individual contradiction records, and not plur_forget, which retires an engram. Removes accumulated false positives from the legacy tension-detection system.',
      annotations: { title: 'Purge Tensions', destructiveHint: true, idempotentHint: true },
      inputSchema: { type: 'object', properties: {} },
      handler: async (_args, plur) => {
        const result = await plur.purgeTensions()
        return {
          purged_conflict_refs: result.purged_count,
          engrams_modified: result.engrams_modified,
          message: `Purged ${result.purged_count} conflict references from ${result.engrams_modified} engrams.`,
        }
      },
    },

    {
      name: 'plur_episode_to_engram',
      description: 'Promote an episode to a persistent episodic engram — useful when a session event deserves long-term memory',
      annotations: { title: 'Episode to Engram', destructiveHint: false, idempotentHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          episode_id: { type: 'string', description: 'Episode ID to promote (from plur_timeline)' },
          scope: { type: 'string', description: 'Scope for the new engram' },
          domain: { type: 'string', description: 'Domain tag for the new engram' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Tags for the new engram' },
          session_id: { type: 'string', description: 'Session this memory belongs to (from plur_session_start). Optional when one session is open. With none or several open and no session_id, no session default applies.' },
        },
        required: ['episode_id'],
      },
      handler: async (args, plur) => {
        // A split window answers with plur_learn's refusal.
        let session: string
        try { session = await _writeSession(args, plur) }
        catch (err) { if (err instanceof RootsDisagreeError) return err.refusal; throw err }
        const engram = await plur.episodeToEngram(args.episode_id as string, {
          scope: args.scope as string | undefined,
          // The same default as every other new write: never the process-wide
          // slot.
          session: session,
          domain: args.domain as string | undefined,
          tags: args.tags as string[] | undefined,
        })
        return {
          id: engram.id,
          statement: engram.statement,
          memory_class: (engram as any).knowledge_type?.memory_class,
          episode_ids: (engram as any).episode_ids,
          source: engram.source,
        }
      },
    },

    {
      name: 'plur_history',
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
        const engramId = args.engram_id as string | undefined
        const limit = (args.limit as number | undefined) ?? 50

        if (engramId) {
          // Also by the memory's own state: one forgotten on another machine has no local forget event.
          const events = withoutForgottenText(plur.getEngramHistory(engramId), await plur.forgottenAmong([engramId]))
          return {
            engram_id: engramId,
            events: events.slice(-limit),
            total: events.length,
          }
        }

        // remote-only: the local history is personal-store bookkeeping;
        // getEngramHistory above answers [] there too.
        refuseLocalFileInRemoteOnly(plur, 'Reading the history of this machine\'s store')
        // Return recent history across all engrams
        const { listHistoryMonths, readHistory } = await import('@plur-ai/core')
        const status = await plur.status()
        const months = listHistoryMonths(status.storage_root)
        const allEvents: HistoryEvent[] = []
        // Read from most recent months first
        for (const month of months.reverse()) {
          const events = readHistory(status.storage_root, month)
          allEvents.push(...events)
          if (allEvents.length >= limit) break
        }
        // Return most recent events
        const recent = allEvents.slice(-limit)
        return {
          events: withoutForgottenText(recent, await plur.forgottenAmong(recent.flatMap(e => [e.engram_id, ...historyQuotes(e)]))),
          total: allEvents.length,
        }
      },
    },

    {
      name: 'plur_report_failure',
      description: 'Report a failure for a procedural engram — triggers procedure evolution via LLM if configured. Only works on procedural engrams. Max 3 revisions per procedure per 24h.',
      // Procedure evolution replaces the procedure's text with what the
      // checker returns, so this is destructive: a direct tool in every
      // profile, refused by plur_admin.
      annotations: { title: 'Report Failure', destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          engram_id: { type: 'string', description: 'ID of the procedural engram that failed' },
          failure_context: { type: 'string', description: 'Description of what went wrong when following this procedure' },
          llm_base_url: { type: 'string', description: 'OpenAI-compatible API base URL for procedure evolution' },
          llm_api_key: { type: 'string', description: 'API key for the LLM' },
          llm_model: { type: 'string', description: 'Model name (default: gpt-4o-mini)' },
        },
        required: ['engram_id', 'failure_context'],
      },
      handler: async (args, plur) => {
        if (args.llm_base_url && args.llm_api_key) refuseModelInRemoteOnly(plur, 'plur_report_failure with a model')
        let llm: LlmFunction | undefined
        if (args.llm_base_url && args.llm_api_key) {
          llm = makeAgentLlm(
            plur,
            args.llm_base_url as string,
            args.llm_api_key as string,
            args.llm_model as string | undefined,
          )
        }

        const result = await plur.reportFailure(
          args.engram_id as string,
          args.failure_context as string,
          llm,
        )

        return {
          engram_id: result.engram.id,
          statement: result.engram.statement,
          evolved: result.evolved,
          engram_version: (result.engram as any).engram_version ?? 1,
          failure_episode_id: result.episode.id,
          note: result.evolved
            ? 'Procedure was improved based on the failure report'
            : 'Failure logged but procedure was not rewritten (no LLM configured or LLM unavailable)',
        }
      },
    },

    {
      name: 'plur_packs_export',
      description: 'Export engrams as a shareable thematic pack with privacy scanning and integrity hash. Filters out private and secret-containing engrams automatically. Output goes to ~/plur-packs/<name> by default.',
      annotations: { title: 'Export pack', destructiveHint: false, idempotentHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Pack name (e.g. "react-patterns", "mcp-design")' },
          description: { type: 'string', description: 'Pack description' },
          filter_domain: { type: 'string', description: 'Filter engrams by domain prefix (e.g. "mcp", "trading")' },
          filter_scope: { type: 'string', description: 'Filter engrams by scope (e.g. "global", "project:myapp")' },
          filter_tags: { type: 'array', items: { type: 'string' }, description: 'Filter by tags' },
          filter_type: { type: 'string', enum: ['behavioral', 'procedural', 'architectural', 'terminological'], description: 'Filter by engram type' },
          output_dir: { type: 'string', description: 'Folder name under ~/plur-packs (default: <name>)' },
          creator: { type: 'string', description: 'Creator name' },
          license: {
            type: 'string',
            description:
              'Licence for the pack as a collection, e.g. "cc-by-4.0", "apache-2.0", "cc0-1.0", or '
              + '"unlicensed" to grant nothing. REQUIRED unless the user has set '
              + 'provenance.default_license in their config — export fails without one. Ask the user '
              + 'which licence applies; do NOT guess. A pack goes to strangers, and leaving this blank '
              + 'does not leave it blank: a share-alike default fills in that nobody agreed to.',
          },
        },
        required: ['name'],
      },
      handler: async (args, plur) => {
        const name = args.name as string
        let engrams = await plur.list({
          domain: args.filter_domain as string | undefined,
          scope: args.filter_scope as string | undefined,
          // Left out by the export itself, which says so.
          include_replaced: true,
        })

        // Additional thematic filters
        const filterTags = args.filter_tags as string[] | undefined
        if (filterTags) {
          engrams = engrams.filter(e =>
            e.tags && filterTags.some((t: string) => e.tags.includes(t))
          )
        }
        const filterType = args.filter_type as string | undefined
        if (filterType) {
          engrams = engrams.filter(e => e.type === filterType)
        }

        const { homedir } = await import('os')
        const { join, basename } = await import('path')
        const { existsSync, readdirSync } = await import('fs')
        // security audit 2026-11-06: output_dir is model-supplied, so only its last segment is used, under ~/plur-packs
        const leaf = basename((args.output_dir as string) || name)
        if (!leaf || leaf === '.' || leaf === '..') return { exported: false, error: `output_dir must name a folder under ~/plur-packs` }
        const outputDir = join(homedir(), 'plur-packs', leaf)
        if (existsSync(outputDir)) {
          const entries = readdirSync(outputDir)
          if (entries.length > 0 && !(entries.includes('SKILL.md') && entries.includes('INTEGRITY'))) {
            return { exported: false, error: `${outputDir} already exists and is not an earlier pack export` }
          }
        }
        let result: ReturnType<typeof plur.exportPack>
        try {
          result = plur.exportPack(engrams, outputDir, {
            name,
            version: '1.0.0',
            description: args.description as string | undefined,
            creator: (args.creator as string) || undefined,
            license: (args.license as string) || undefined,
            scope: args.filter_scope as string | undefined,
          })
        } catch (err) {
          // Export refuses to run without a licence. For an agent that refusal
          // has to say what to DO, not only why — and what to do is ask the
          // user, never pick one.
          const message = (err as Error).message
          if (/needs a licence/.test(message)) {
            return {
              exported: false,
              error: 'This pack has no licence, and export will not choose one.',
              next_step: 'Ask the user which licence applies to this pack (for example cc-by-4.0, apache-2.0, cc0-1.0, '
                + 'or "unlicensed" to grant nothing) and call plur_packs_export again with `license` set. '
                + 'The user can also set provenance.default_license in their config to answer once.',
              name,
            }
          }
          throw err
        }
        return {
          path: result.path,
          engram_count: result.engram_count,
          integrity: result.integrity,
          match_terms: result.match_terms,
          privacy_clean: result.privacy.clean,
          privacy_issues: result.privacy.issues.length,
          ...(result.not_served ? { not_served: result.not_served } : {}),
          name,
        }
      },
    },

    {
      name: 'plur_similarity_search',
      description: 'Use this to check whether a statement duplicates or overlaps what is already stored: embedding-only, local, with a raw cosine score per hit — not plur_recall, which is the search to use when you want relevant memories on a topic. Search engrams by cosine similarity, returning scores. Used for dedup classification — scores > 0.9 indicate duplicates, 0.7-0.9 related, < 0.7 new.',
      annotations: { title: 'Similarity search', readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query to find similar engrams' },
          include_replaced: { type: 'boolean', description: 'Also return engrams a correction replaced, marked.' },
          limit: { type: 'number', description: 'Max results to return (default 20)' },
          scope: { type: 'string', description: 'Filter by scope (also includes global)' },
        },
        required: ['query'],
      },
      handler: async (args, plur) => {
        const results = await plur.similaritySearch(args.query as string, {
          limit: args.limit as number | undefined,
          scope: args.scope as string | undefined,
          include_replaced: args.include_replaced === true,
          session: await _readSession(args, plur),
        })
        recordLookup(plur, args, results.map(r => r.engram.id), String(args.query ?? ''))
        return {
          results: results.map(r => ({
            engram_id: r.engram.id,
            statement: r.engram.statement + serveMarkText(r.engram),
            ...serveMarkFields(r.engram),
            scope: r.engram.scope,
            cosine_score: Math.round(r.score * 1000) / 1000,
            type: r.engram.type,
            polarity: (r.engram as any).polarity,
            tags: r.engram.tags,
          })),
          count: results.length,
        }
      },
    },

    {
      name: 'plur_profile',
      description: 'Generate or retrieve a cognitive profile — a narrative summary synthesized from stored engrams. Cached for 24h.',
      // security audit 2026-11-06: not read-only, it sends memory to a model and writes profile_cache.json
      annotations: { title: 'Cognitive profile', readOnlyHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', description: 'Filter engrams by scope' },
          llm_base_url: { type: 'string', description: 'OpenAI-compatible API base URL' },
          llm_api_key: { type: 'string', description: 'API key for the LLM' },
          llm_model: { type: 'string', description: 'Model name' },
          force_regenerate: { type: 'boolean', description: 'Force regeneration (default false)' },
        },
      },
      handler: async (args, plur) => {
        // remote-only: the profile cache is derived from personal memory, and
        // a profile generated here would be kept on this machine.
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
        const model = (args.llm_model as string) ?? selectModelForOperation('profile', status.config?.llm)
        const llm = makeAgentLlm(plur, args.llm_base_url as string, args.llm_api_key as string, model)
        const engrams = await plur.withoutWithheld(await plur.list({ scope: args.scope as string | undefined, include_replaced: false }))
        const profile = await generateProfile(engrams, llm, storagePath, status.config?.profile?.cache_ttl_hours ?? 24)
        return { profile, source: 'generated', engram_count: engrams.length, model }
      },
    },
  ]
}
