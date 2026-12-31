import {
  assessLearnCompleteness, changeWarnings, ExtensionRefusedError, isSharedScope, learnContextContent,
  NO_SESSION, parseReaders, PinDeniedError, pinRequestOf, refusalError, RemoteOnlyWriteError,
  ScopeLockedError,
  StrictLearnError, StructuredDataError,
  type Engram, type LearnContext, type LlmFunction, type Plur,
} from '@plur-ai/core'
import { llmFromEnv } from '@plur-ai/gateway/harness'
import { recordTelemetry } from '../telemetry.js'
import { defineTool, type RegisteredToolDefinition } from './define.js'
import { namedScopeProblem, refuseNamedScope, scopeLockedFields } from './named-scope.js'
import type { WriteSessionTarget } from './types.js'
import {
  COMMITMENT_INPUT, CONTRAINDICATIONS_INPUT, EPISTEMIC_INPUT, HINTS_INPUT, MEASURED_UNDER_COMPACT_INPUT,
  MEASURED_UNDER_INPUT, RECONSIDER_WHEN_INPUT, STATEMENT_INPUT, STRICT_INPUT, TYPE_INPUT,
  VERTICALS_INPUT, VISIBILITY_INPUT,
} from './schemas.js'
import {
  BLANK_SCOPE, mcpCanary, readTrustedProjectConfig, RootsDisagreeError,
  _folderContext, _resolveInjectionSession, _writeSession,
} from './session-state.js'
import {
  composeHints, coversScopeNames, deliveryFields, describeRefusedRoute, hintsOf,
  learnDecision, MCP_REINFORCE_EXACT_DEFAULT, PIN_REQUEST_NOTE, pinDeniedReply,
  pinRequestReply, savedReadId, saveExtensionFields, _estimatePinnedCost,
} from './shared-helpers.js'

interface RoutedInfo { scope: string; confidence: number; reason: string }
interface DemotedInfo { from: string; to: string; patterns: string }
interface ExpiryExtractedInfo { valid_until: string; phrase: string }

interface EngramRuntimeMeta {
  _outbox?: boolean
  _demoted?: DemotedInfo
  _routed?: RoutedInfo
  _routeRefused?: RoutedInfo
  _expiry_extracted?: ExpiryExtractedInfo
}

function runtimeMetaOf(engram: { structured_data?: Record<string, unknown> }): EngramRuntimeMeta {
  return (engram.structured_data ?? {}) as EngramRuntimeMeta
}

interface LearnBaseInput {
  statement: string
  type?: LearnContext['type']
  scope?: string
  domain?: string
  tags?: string[]
  rationale?: string
  source?: string
  pinned?: boolean
  commitment?: LearnContext['commitment']
  valid_from?: string
  valid_until?: string
  measured_under?: Record<string, string>
  contraindications?: string[]
  verticals?: LearnContext['verticals']
  epistemic?: LearnContext['epistemic']
  reconsider_when?: string[]
  structured_data?: LearnContext['structured_data']
  claim_class?: LearnContext['claim_class']
  strict?: boolean
  visibility?: LearnContext['visibility']
}

interface LearnArgs extends LearnBaseInput {
  hints?: Record<string, unknown>
  structured_data?: LearnContext['structured_data']
  locked_reason?: string
  supersedes?: string[]
  folder?: string
  session_id?: string
  attribution?: LearnContext['attribution']
  claim_class?: LearnContext['claim_class']
  license?: LearnContext['license']
  readers?: string
}

interface LearnBatchArgs {
  engrams?: LearnBaseInput[]
  max_llm_calls?: number
  session_id?: string
}

/** Echo any auto-extracted expiry date with a confirmation note; never apply silently. */
function temporalEcho(engram: { temporal?: { valid_from?: string; valid_until?: string }; structured_data?: Record<string, unknown> }): Record<string, unknown> {
  const extracted = runtimeMetaOf(engram)._expiry_extracted
  return {
    ...(engram.temporal?.valid_from ? { valid_from: engram.temporal.valid_from } : {}),
    ...(engram.temporal?.valid_until ? { valid_until: engram.temporal.valid_until } : {}),
    ...(extracted ? { expiry_note: `Parsed expiry phrase "${extracted.phrase}" from the statement → temporal.valid_until=${extracted.valid_until}. The engram stops injecting/recalling after that date. If this is wrong, re-learn with an explicit valid_until.` } : {}),
  }
}

function buildScopeHint(plur: Plur, explicitScope: boolean, engramScope: string, wasRouted: boolean, delivery: string): { scope_hint?: string } {
  if (plur.folderScopeLock()) return {}
  if (explicitScope || wasRouted || isSharedScope(engramScope) || delivery !== 'local') return {}
  let remote: Array<{ scope: string }> = []
  try { remote = plur.getWritableRemoteScopes() } catch { return {} }
  if (remote.length === 0 || remote.some(s => s.scope === engramScope)) return {}
  const scopes = remote.map(s => `"${s.scope}"`).join(', ')
  return {
    scope_hint:
      `Stored at "${engramScope}" because no scope was passed, but a team store is configured (${scopes}). ` +
      `If this is team/engineering knowledge, re-learn it with an explicit scope so it reaches the shared ` +
      `store; keep genuinely personal notes at the default scope.`,
  }
}

function buildDomainHint(plur: Plur, hasDomain: boolean, explicitScope: boolean, wasRouted: boolean): { domain_hint?: string } {
  if (hasDomain || explicitScope || wasRouted) return {}
  const coversScopes = coversScopeNames(plur)
  if (coversScopes.length === 0) return {}
  return {
    domain_hint:
      `No domain set — without a dotted domain this engram cannot auto-route to a covers-declaring scope ` +
      `(${coversScopes.join(', ')}) and is harder to re-scope later. Set domain on every plur_learn, ` +
      `shape "<org>.<team>.<area>" (e.g. "plur.engineering.mcp") — see the domain convention in CLAUDE.md.`,
  }
}

function detectRedraft(supersedes: string[] | undefined): { superseded_today: string[]; note: string } | undefined {
  if (!supersedes?.length) return undefined
  const today = new Date().toISOString().slice(0, 10)
  const sameDay = supersedes.filter(id => {
    const m = /(\d{4})-(\d{2})-?(\d{2})/.exec(id)
    return m ? `${m[1]}-${m[2]}-${m[3]}` === today : false
  })
  if (!sameDay.length) return undefined
  return {
    superseded_today: sameDay,
    note: 'You are replacing an engram minted today — that is a redraft, not a correction, and it leaves a chain of near-identical records behind. Think the assertion through once and write it once. If the earlier one was simply wrong, retire it with plur_forget instead of stacking another supersede.',
  }
}

function buildCommonLearnContext(
  item: LearnBaseInput,
  target: WriteSessionTarget,
  projectDomain: string | undefined,
  sessionId: string | undefined,
): LearnContext {
  return {
    type: item.type,
    scope: item.scope,
    // .plur.yaml `domain:` as the default; explicit argument always wins.
    domain: item.domain ?? projectDomain,
    source: item.source,
    tags: item.tags,
    rationale: item.rationale,
    commitment: item.commitment,
    pinned: item.pinned,
    visibility: item.visibility,
    actor: 'agent' as const,
    valid_from: item.valid_from,
    valid_until: item.valid_until,
    measured_under: item.measured_under,
    contraindications: item.contraindications,
    verticals: item.verticals,
    epistemic: item.epistemic,
    reconsider_when: item.reconsider_when,
    structured_data: item.structured_data,
    claim_class: item.claim_class,
    strict: item.strict,
    // Session default scope + optional workspace defaultScope; never persisted.
    session: target.session,
    ...(target.defaultScope !== undefined ? { defaultScope: target.defaultScope } : {}),
    session_id: sessionId,
    reinforce_exact_default: MCP_REINFORCE_EXACT_DEFAULT,
  }
}

async function formatLearnSuccess(
  engram: Engram,
  statement: string,
  context: LearnContext,
  supersedes: string[] | undefined,
  plur: Plur,
  gateWarnings: Record<string, unknown>,
  explicitScope: boolean,
  hasDomain: boolean,
): Promise<Record<string, unknown>> {
  const delivered = plur.deliveryOf(engram, context.scope)
  const meta = runtimeMetaOf(engram)
  const isOutbox = !!meta._outbox
  const demoted = meta._demoted
  const routed = meta._routed
  const routeRefused = meta._routeRefused
  mcpCanary.signal('learn_activity')
  recordTelemetry('learn')
  // Near-duplicate check runs after the write and never blocks or alters it.
  const dedup = isOutbox ? undefined : await plur.nearDuplicates(statement, context, plur.readIdFor(engram))
  // A same-day redraft is reported, never blocked.
  const redraft = detectRedraft(supersedes)
  const composition = composeHints(statement, context.rationale, context.source)
  const completeness = assessLearnCompleteness(engram)
  return {
    id: savedReadId(engram, plur, isOutbox),
    statement: engram.statement,
    scope: engram.scope,
    type: engram.type,
    pinned: engram.pinned === true,
    content_hash: engram.content_hash,
    completeness,
    ...gateWarnings,
    ...learnDecision(engram, plur),
    ...deliveryFields(delivered, { includeHost: true, includeTopWarning: true }),
    ...saveExtensionFields(engram, plur),
    ...(dedup?.near_duplicates?.length ? { dedup } : {}),
    ...(redraft ? { redraft } : {}),
    ...(context.pinned === true ? pinRequestReply(engram) : {}),
    ...(composition ? { composition } : {}),
    ...temporalEcho(engram),
    ...buildScopeHint(plur, explicitScope, engram.scope, !!routed, delivered.delivery),
    ...buildDomainHint(plur, hasDomain, explicitScope, !!routed),
    ...(isOutbox ? { outbox: true, warning: delivered.reason ?? 'Remote write failed; engram queued locally for retry on next session start or plur_sync.' } : {}),
    ...(demoted ? { demoted: true, requested_scope: demoted.from, warning: `Sensitive content (${demoted.patterns}) detected — stored at "${demoted.to}"/private instead of the requested shared scope "${demoted.from}". If this is a false positive, re-scope deliberately.` } : {}),
    ...(routed ? { routed: { scope: routed.scope, confidence: routed.confidence, reason: routed.reason }, info: `No scope was provided; auto-routed to "${routed.scope}" (confidence ${routed.confidence}) because its content matched that scope's covers. Pass an explicit scope to override.` } : {}),
    ...(routeRefused ? (() => {
      const why = describeRefusedRoute(routeRefused.scope)
      return { route_refused: { scope: routeRefused.scope, confidence: routeRefused.confidence, reason: routeRefused.reason, kind: why.kind }, warning: `No scope was provided. This content matched ${why.what} (confidence ${routeRefused.confidence}), but ${why.rule} — it was stored at "${engram.scope}" instead. If it belongs there, pass scope: "${routeRefused.scope}" explicitly, or move it with plur_rescope.` }
    })() : {}),
  }
}

function isNonFallbackLearnError(err: unknown): boolean {
  return err instanceof RemoteOnlyWriteError
    || err instanceof ScopeLockedError
    || err instanceof ExtensionRefusedError
    || err instanceof StrictLearnError
    || err instanceof StructuredDataError
    || err instanceof TypeError
}

async function learnWithFallback(
  statement: string,
  context: LearnContext & { llm?: LlmFunction },
  supersedes: string[] | undefined,
  plur: Plur,
  gateWarnings: Record<string, unknown>,
  explicitScope: boolean,
  hasDomain: boolean,
): Promise<Record<string, unknown>> {
  try {
    const engram = await plur.learnRouted(statement, context)
    return await formatLearnSuccess(engram, statement, context, supersedes, plur, gateWarnings, explicitScope, hasDomain)
  } catch (err) {
    if (isNonFallbackLearnError(err)) throw err
    if (err instanceof PinDeniedError) return pinDeniedReply(err)
    const engram = await plur.learn(statement, context)
    const delivered = plur.deliveryOf(engram, context.scope)
    const meta = runtimeMetaOf(engram)
    const isOutbox = !!meta._outbox
    mcpCanary.signal('learn_activity')
    recordTelemetry('learn')
    return {
      id: savedReadId(engram, plur, isOutbox),
      statement: engram.statement,
      scope: engram.scope,
      type: engram.type,
      completeness: assessLearnCompleteness(engram),
      ...learnDecision(engram, plur),
      ...gateWarnings,
      ...(context.pinned === true ? pinRequestReply(engram) : {}),
      ...deliveryFields(delivered, { includeHost: true }),
      ...temporalEcho(engram),
      ...buildScopeHint(plur, explicitScope, engram.scope, !!meta._routed, delivered.delivery),
      ...buildDomainHint(plur, hasDomain, explicitScope, !!meta._routed),
      ...(isOutbox ? { outbox: true } : {}),
      warning: isOutbox
        ? `Remote write failed (${(err as Error).message}); engram queued for retry.`
        : `Routed write failed (${(err as Error).message}); stored through the local learn() fallback at "${engram.scope}".`,
    }
  }
}

async function resolveLearnTarget(args: LearnArgs, plur: Plur): Promise<WriteSessionTarget> {
  if (typeof args.folder === 'string' && args.folder.length > 0) {
    const folderCtx = _folderContext(args)
    if (!folderCtx?.resolveFolder) throw new Error('folder hint requires an active workspace context.')
    const hint = await folderCtx.resolveFolder(args.folder)
    if (!hint.ok) throw new Error(hint.error)
    return { session: NO_SESSION, defaultScope: hint.scope }
  }
  return _writeSession(args, plur)
}

async function handleLearn(args: LearnArgs, plur: Plur): Promise<unknown> {
  let target: WriteSessionTarget
  try { target = await resolveLearnTarget(args, plur) }
  catch (err) { if (err instanceof RootsDisagreeError) return err.refusal; throw err }

  await refuseNamedScope(args.scope, args, plur, target)

  const llm: LlmFunction | undefined = llmFromEnv()
  const projectDomain = readTrustedProjectConfig(plur).domain ?? undefined
  const context: LearnContext & { llm?: LlmFunction } = {
    ...hintsOf(args),
    ...buildCommonLearnContext(args, target, projectDomain, _resolveInjectionSession(args)),
    structured_data: args.structured_data,
    locked_reason: args.locked_reason,
    supersedes: args.supersedes,
    // Passed through untouched: never invent an agent or guess a claim class.
    attribution: args.attribution,
    claim_class: args.claim_class,
    license: args.license,
    ...(args.readers ? { readers: parseReaders(args.readers) } : {}),
    session_id: _resolveInjectionSession(args),
    llm,
  }
  const explicitScope = typeof args.scope === 'string' && args.scope.length > 0
  const hasDomain = typeof args.domain === 'string' && args.domain.length > 0

  // Ask the write gate before anything is written: refused statements are never saved, repairs become warnings.
  const admission = plur.admitWrite({
    operation: 'learn', caller: 'plur_learn', statement: args.statement,
    fields: learnContextContent(context), toolSupplied: true,
  })
  if (!admission.ok) throw refusalError(admission)
  const statement = admission.statement!
  const said = changeWarnings(admission.changes, statement)
  const gateWarnings = said.length > 0 ? { warnings: said } : {}

  // A pin this caller may not make is refused (deny) or recorded as a pin request.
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

  const saved = await learnWithFallback(statement, context, args.supersedes, plur, gateWarnings, explicitScope, hasDomain)
  return { ...saved, ...scopeLockedFields(plur, args.scope) }
}

interface BatchFailure { index: number; statement?: string; error: string }
interface BatchPreparedItem { statement: string; context: LearnContext }

function prepareBatchItems(
  raw: LearnBaseInput[],
  args: LearnBatchArgs,
  plur: Plur,
  batchTarget: WriteSessionTarget,
): { items: BatchPreparedItem[]; gateWarnings: string[]; gateRefused: Map<number, string> } {
  const projectDomain = readTrustedProjectConfig(plur).domain ?? undefined
  // Write-gate repairs are always reported per item; a refused item never aborts the rest of the batch.
  const gateWarnings: string[] = []
  const gateRefused = new Map<number, string>()
  const items = raw.map((e, i) => {
    const admission = plur.admitWrite({ operation: 'learn', caller: 'plur_learn_batch', statement: e.statement, toolSupplied: true })
    let statement: string
    if (!admission.ok) {
      gateRefused.set(i, admission.reason)
      statement = String(e.statement ?? '')
    } else {
      if (typeof e.scope === 'string' && e.scope.trim() === '') gateRefused.set(i, BLANK_SCOPE)
      for (const w of changeWarnings(admission.changes, admission.statement)) gateWarnings.push(`engrams[${i}]: ${w}`)
      statement = admission.statement!
    }
    return {
      statement,
      context: {
        ...buildCommonLearnContext(e, batchTarget, projectDomain, _resolveInjectionSession(args)),
        session_id: _resolveInjectionSession(args),
      },
    }
  })
  return { items, gateWarnings, gateRefused }
}

async function admitBatchWithPinQuota(
  items: BatchPreparedItem[],
  gateRefused: Map<number, string>,
  plur: Plur,
): Promise<{ admitted: number[]; gateFailures: BatchFailure[] }> {
  const gateFailures: BatchFailure[] = [...gateRefused].map(([index, error]) => ({ index, error }))
  let admitted = items.map((_, i) => i).filter(i => !gateRefused.has(i))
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
  return { admitted, gateFailures }
}

type BatchResultEntry = Awaited<ReturnType<Plur['learnBatch']>>['results'][number]

function buildBatchWarningsAndHints(
  raw: LearnBaseInput[],
  results: BatchResultEntry[],
  failures: BatchFailure[],
  plur: Plur,
): { batchDomainHint: { domain_hint?: string }; warnings: string[] } {
  const routedInputs = new Set<number>()
  for (const r of results) {
    if (runtimeMetaOf(r.engram)._routed !== undefined && r.input_index !== undefined) routedInputs.add(r.input_index)
  }
  let batchDomainHint: { domain_hint?: string } = {}
  const noDomainCount = raw.filter((e, i) =>
    !(typeof e.domain === 'string' && e.domain.length > 0) &&
    !(typeof e.scope === 'string' && e.scope.length > 0) &&
    !routedInputs.has(i)).length
  if (noDomainCount > 0) {
    const coversScopes = coversScopeNames(plur)
    if (coversScopes.length > 0) {
      batchDomainHint = {
        domain_hint:
          `${noDomainCount} of ${raw.length} item(s) had no domain and no explicit scope — they cannot ` +
          `auto-route to a covers-declaring scope (${coversScopes.join(', ')}) and are harder to re-scope ` +
          `later. Set domain on every item, shape "<org>.<team>.<area>" — see the domain convention in CLAUDE.md.`,
      }
    }
  }

  const refusedScopes = [...new Set(results
    .map(r => runtimeMetaOf(r.engram)._routeRefused?.scope)
    .filter((sc): sc is string => typeof sc === 'string'))]
  const refusedCount = results.filter(r => runtimeMetaOf(r.engram)._routeRefused !== undefined).length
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
  return { batchDomainHint, warnings }
}

function formatBatchResultItem(r: BatchResultEntry, raw: LearnBaseInput[], plur: Plur): Record<string, unknown> {
  const meta = runtimeMetaOf(r.engram)
  const isOutbox = !!meta._outbox
  // Each batch item always reports where it was saved, including auto-routes and refused shared routes.
  const routed = meta._routed
  const routeRefused = meta._routeRefused
  const requested = r.input_index !== undefined ? raw[r.input_index]?.scope : undefined
  const delivered = plur.deliveryOf(r.engram, typeof requested === 'string' ? requested : undefined)
  return {
    input_index: r.input_index,
    id: savedReadId(r.engram, plur, isOutbox),
    ...saveExtensionFields(r.engram, plur),
    ...deliveryFields(delivered),
    statement: r.engram.statement,
    scope: r.engram.scope,
    type: r.engram.type,
    completeness: r.completeness ?? assessLearnCompleteness(r.engram),
    decision: r.decision,
    ...(r.existing_id ? { existing_id: r.existing_id } : {}),
    ...(r.decision === 'REINFORCE' && r.input_index !== undefined
      ? { reinforced: { existing_statement: r.engram.statement, swallowed: String(raw[r.input_index]?.statement ?? '') } }
      : {}),
    ...(r.likely_duplicate_of ? { likely_duplicate_of: r.likely_duplicate_of } : {}),
    ...(r.tensions?.length ? { tensions: r.tensions } : {}),
    ...(r.review_error ? { review_error: r.review_error } : {}),
    ...(r.dedup ? { dedup: r.dedup } : {}),
    ...scopeLockedFields(plur, requested),
    ...(routed ? { routed: { scope: routed.scope, confidence: routed.confidence, reason: routed.reason } } : {}),
    ...(routeRefused ? { route_refused: { scope: routeRefused.scope, confidence: routeRefused.confidence, reason: routeRefused.reason } } : {}),
  }
}

async function handleLearnBatch(args: LearnBatchArgs, plur: Plur): Promise<unknown> {
  const llm = llmFromEnv()
  const raw = Array.isArray(args.engrams) ? args.engrams : []
  if (raw.length === 0) {
    return { ids: [], results: [], stats: { added: 0, updated: 0, merged: 0, noops: 0, failed: 0 }, failures: [], warning: 'No engrams provided — pass a non-empty `engrams` array.' }
  }
  let batchTarget: WriteSessionTarget
  try { batchTarget = await _writeSession({ ...args, scope: undefined }, plur, undefined, false, raw.every(e => typeof e.scope === 'string' && e.scope.trim() !== '')) }
  catch (err) { if (err instanceof RootsDisagreeError) return err.refusal; throw err }

  const { items, gateWarnings, gateRefused } = prepareBatchItems(raw, args, plur, batchTarget)
  for (const [i, e] of raw.entries()) {
    const problem = gateRefused.has(i) ? null : await namedScopeProblem(e.scope, args, plur, batchTarget)
    if (problem) gateRefused.set(i, problem)
  }
  const { admitted, gateFailures } = await admitBatchWithPinQuota(items, gateRefused, plur)
  const maxLlmCalls = typeof args.max_llm_calls === 'number' ? args.max_llm_calls : undefined
  const batchOut = admitted.length === 0
    ? { results: [], stats: { added: 0, updated: 0, merged: 0, noops: 0, failed: 0 }, failures: [] }
    : await plur.learnBatch(admitted.map(i => items[i]), llm, maxLlmCalls !== undefined ? { maxLlmCalls } : undefined)

  const results = batchOut.results.map(r => ({
    ...r, input_index: r.input_index !== undefined ? admitted[r.input_index] : undefined,
  }))
  const failures = [
    ...batchOut.failures.map(({ statement, refused, ...f }) => ({ ...f, ...(refused ? {} : { statement }), index: admitted[f.index] ?? f.index })),
    ...gateFailures,
  ].sort((a, b) => a.index - b.index)
  const stats = { ...batchOut.stats, failed: (batchOut.stats.failed ?? 0) + gateFailures.length }
  mcpCanary.signal('learn_activity')
  recordTelemetry('learn')

  const ids: (string | null)[] = raw.map(() => null)
  for (const r of results) {
    if (r.input_index !== undefined) {
      ids[r.input_index] = savedReadId(r.engram, plur, !!runtimeMetaOf(r.engram)._outbox)
    }
  }
  const { batchDomainHint, warnings } = buildBatchWarningsAndHints(raw, results, failures, plur)
  const pinRequests = results
    .filter(r => r.input_index !== undefined && raw[r.input_index]?.pinned === true && pinRequestOf(r.engram as never))
    .map(r => ids[r.input_index!]!)

  return {
    ids,
    ...(pinRequests.length > 0 ? { pin_requests: pinRequests, pin_note: PIN_REQUEST_NOTE } : {}),
    // Batch learning never overwrites: a checker update or merge becomes a new linked memory.
    results: results.map((r) => formatBatchResultItem(r, raw, plur)),
    stats,
    ...batchDomainHint,
    ...(failures.length > 0 ? { failures } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
    ...(gateWarnings.length > 0 ? { warnings: gateWarnings } : {}),
  }
}

const LEARN_TOOLS: RegisteredToolDefinition[] = [
  defineTool<LearnArgs>({
    name: 'plur_learn',
    folderGated: true,
    cursorCore: true,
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
        statement: STATEMENT_INPUT,
        type: TYPE_INPUT,
        scope: { type: 'string', description: 'Namespace, e.g. global, project:myapp, or a team scope that is set up here. Any other team scope is refused.' },
        domain: { type: 'string', description: 'Domain tag, e.g. software.deployment' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Searchable keyword tags — contribute to BM25/embedding recall, so concrete keywords pay off' },
        rationale: { type: 'string', description: 'The mechanism that makes the statement true, and therefore the condition under which it would STOP being true. One sentence. "Because the user said so on <date>" is a citation, not a mechanism: that belongs in `source`. This text is indexed, so a real mechanism also carries concrete nouns a future query can match. NOTE: constraints render without rationale, so a mechanism a prohibition needs the model to weigh must stay in the statement.' },
        source: { type: 'string', description: 'Origin of this knowledge (URL, conversation ref, etc.)' },
        structured_data: {
          type: 'object',
          description: 'Structured metadata for the memory (optional). Core keys: `body` (≤2,000 chars, indexed for recall), `kind` (sets memory_class when omitted), `outcome` ("success"/"failure" or short stated result). Custom JSON keys are also preserved (≤8 KB and depth ≤16 per key); `_`-prefixed and reserved PLUR keys (`pin_request`, `enrichment`) are rejected.',
          properties: {
            body: { type: 'string', description: 'Structured body: "When: … Asks: … Do: … Why: … Pitfalls: … Anchors: …". At most ~300 tokens (2,000 characters).' },
            kind: { type: 'string', enum: ['rule', 'tool', 'fact', 'preference', 'experience', 'failure_lesson'], description: 'rule = convention to follow; tool = pointer to a command/script/endpoint/file; fact = how something is; preference = a taste or style choice; experience = what happened in a past attempt; failure_lesson = what went wrong and what to avoid next time.' },
            outcome: { type: 'string', description: '"success" or "failure", or a short stated result. Only when the source says so — never guess.' },
          },
          additionalProperties: true,
        },
        pinned: { type: 'boolean', description: 'Always-load flag. If true, this engram bypasses the keyword-relevance gate at injection time. Use sparingly: meta-rules, safety conventions, core operating principles only. Pin only on the user\'s word. Where the owner reserved pinning (pinning.agents: request) the engram is stored unpinned with a pin request the owner reviews (the reply says so); with pinning.agents: deny the write is refused.' },
        commitment: COMMITMENT_INPUT,
        locked_reason: { type: 'string', description: 'Why this engram is locked (only meaningful when commitment=locked)' },
        valid_from: { type: 'string', description: 'ISO date (YYYY-MM-DD) the knowledge becomes valid — inject/recall skip the engram before this date' },
        valid_until: { type: 'string', description: 'ISO date (YYYY-MM-DD) the knowledge expires — inject/recall skip the engram after this date. Set this for any time-bound fact (offers, deadlines, temporary endpoints). When omitted, an explicit expiry phrase in the statement ("valid until 31 May 2026") is auto-parsed and echoed back' },
        supersedes: { type: 'array', items: { type: 'string' }, description: 'Engram IDs this statement intentionally replaces. Writes relations.supersedes on the new engram and the reverse superseded_by edge on each local target. Supersedes-linked pairs are skipped by tension scans — an intentional update is not a contradiction. Use when updating a standing fact (new version, changed rule) rather than contradicting it.' },
        session_id: { type: 'string', description: 'Session this write belongs to (from plur_session_start). Resolves the session default scope (incl. mid-session plur_session_scope changes) when no explicit scope is passed. Optional when one session is open. With none or several open and no session_id, NO session default applies: the write takes the unscoped path.' },
        folder: { type: 'string', description: 'Optional subfolder inside the open workspace roots (for example a git checkout below a parent workspace root). Resolves the default write scope from that folder under the same trust rules when no explicit scope is passed; paths outside the workspace roots are refused.' },
        measured_under: MEASURED_UNDER_INPUT,
        contraindications: CONTRAINDICATIONS_INPUT,
        verticals: VERTICALS_INPUT,
        epistemic: EPISTEMIC_INPUT,
        reconsider_when: RECONSIDER_WHEN_INPUT,
        strict: STRICT_INPUT,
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
    handler: handleLearn,
  }),

  defineTool<LearnBatchArgs>({
    name: 'plur_learn_batch',
    folderGated: true,
    cursorCore: false,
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
    // A batch never overwrites or deletes an existing memory, so it is not destructive and stays behind plur_admin.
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
              statement: STATEMENT_INPUT,
              type: TYPE_INPUT,
              scope: { type: 'string', description: 'Namespace, e.g. global, project:myapp, or a team scope that is set up here. Any other team scope is refused.' },
              domain: { type: 'string', description: 'Domain tag, e.g. software.deployment' },
              tags: { type: 'array', items: { type: 'string' }, description: 'Searchable keyword tags — contribute to BM25/embedding recall' },
              rationale: { type: 'string', description: 'Why this knowledge matters — also enters the search corpus' },
              source: { type: 'string', description: 'Origin of this knowledge (URL, conversation ref, etc.)' },
              pinned: { type: 'boolean', description: 'Always-load flag. Use sparingly: meta-rules, safety conventions, core principles.' },
              commitment: COMMITMENT_INPUT,
              valid_from: { type: 'string', description: 'ISO date (YYYY-MM-DD) the knowledge becomes valid' },
              valid_until: { type: 'string', description: 'ISO date (YYYY-MM-DD) the knowledge expires' },
              visibility: VISIBILITY_INPUT,
              measured_under: MEASURED_UNDER_COMPACT_INPUT,
              contraindications: CONTRAINDICATIONS_INPUT,
              verticals: VERTICALS_INPUT,
              epistemic: EPISTEMIC_INPUT,
              reconsider_when: RECONSIDER_WHEN_INPUT,
              claim_class: {
                type: 'string',
                enum: ['observed', 'documented', 'structural', 'asserted', 'inferred', 'revised'],
                description: 'Claim kind (see plur_learn).',
              },
              structured_data: {
                type: 'object',
                description: 'Structured metadata (`body`, `kind`, `outcome`, plus validated custom JSON keys).',
                properties: {
                  body: { type: 'string' },
                  kind: { type: 'string', enum: ['rule', 'tool', 'fact', 'preference', 'experience', 'failure_lesson'] },
                  outcome: { type: 'string' },
                },
                additionalProperties: true,
              },
              strict: STRICT_INPUT,
            },
            required: ['statement'],
          },
        },
        max_llm_calls: { type: 'number', description: 'Max LLM dedup calls across the whole batch (default 50). Once spent, remaining items fall back to the local cosine path (no API cost); the dedup.mode on each result says which ran. Pass a large number to opt out.' },
        session_id: { type: 'string', description: 'Session these writes belong to (from plur_session_start). Resolves the session default scope for items without an explicit scope, exactly as plur_learn does. Optional when one session is open. With none or several open and no session_id, NO session default applies: the write takes the unscoped path.' },
      },
      required: ['engrams'],
    },
    handler: handleLearnBatch,
  }),
]

export function learnTools(): RegisteredToolDefinition[] {
  return LEARN_TOOLS
}
