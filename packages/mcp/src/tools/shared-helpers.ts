import { join } from 'path'
import {
  collapseLineTerminators, formatLayer3, folderMapProblem, isSharedScope, loadConfig, mcpRemoteWarningLine,
  normalizeEndpointUrl, PinDeniedError, pinRequestOf, RemoteOnlyWriteError,
  serveMarkFields, serveMarkText, heldBy,
  type Engram, type FolderMapProblem, type InjectionResult, type LlmFunction,
  type Plur, type RecallRemoteReport, type RemoteStoreStatusEntry,
} from '@plur-ai/core'
import { makeHttpLlm } from '@plur-ai/gateway/harness'
import { notaryClaim } from '@plur-ai/gateway'
import { folderMapAdvice } from '../folder-map-advice.js'
import { _resolveInjectionSession } from './session-state.js'

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

// security audit 2026-11-06: llm_base_url is agent-supplied; memory goes only to loopback or a URL in llm.base_urls
export function makeAgentLlm(plur: Plur, baseUrl: string, apiKey: string, model?: string): LlmFunction {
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

/**
 * Render an observation age as a short human suffix.
 *
 * Doctor lines that report a cached outcome must say WHEN it was observed, so
 * "timeout 3h ago" reads as a record of a past call the operator can weigh
 * against the live probe beside it, not as a present-tense fact.
 */
export function formatAge(ageMs: number | undefined): string {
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
 * Report what the remote leg did for THIS call (`remote`) and whether results are complete. Added fields only;
 * `remote_stores` stays the per-process latest outcome per host.
 */
export function attachRecallReport(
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

/**
 * Attach per-host remote degradation (non-ok or `dropped_scopes`) as a structured block plus ONE prose `warning`
 * line from the shared core table. Healthy hosts attach nothing.
 */
export function attachRemoteStoreDegradation(response: Record<string, unknown>, plur: Plur): void {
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

export function hintsOf(args: { hints?: Record<string, unknown> }): { hints?: Record<string, unknown> } {
  const { hints } = args
  return hints !== null && typeof hints === 'object' && !Array.isArray(hints) ? { hints } : {}
}

/** The id a later rating can name, and what extensions returned and did. */
export function extensionFields(r: { injection_id?: string; extensions?: unknown }): Record<string, unknown> {
  return { ...(r.injection_id ? { injection_id: r.injection_id } : {}), ...(r.extensions ? { extensions: r.extensions } : {}) }
}

/** What a save says when an extension held it, and what extensions returned. */
export function saveExtensionFields(engram: object, plur: Plur): Record<string, unknown> {
  const held = heldBy(engram)
  const extensions = plur.extensionsOf(engram)
  return {
    ...(extensions ? { extensions } : {}),
    ...(held ? { held_by: held, warning: `The extension "${held}" holds this for review: it is saved as a draft and is not loaded automatically. Tell the user it is waiting for them.` } : {}),
  }
}

/**
 * Record what a lookup returned for the session manifest: after the reply, and
 * only when a session resolves.
 */
export function recordLookup(plur: Plur, args: { session_id?: unknown }, ids: string[], query: string): void {
  try {
    const record = { session_id: _resolveInjectionSession(args), ids, query }
    setImmediate(() => { try { plur.recordRecall(record) } catch { /* best-effort */ } })
  } catch { /* best-effort */ }
}

/**
 * The dedup decision a single-write entry point reports. `learn()` /
 * `learnRouted()` return the EXISTING engram, with `write_count` incremented,
 * when the write was absorbed as a duplicate; a fresh engram has write_count 1
 * (or none). Mirrors plur_learn_batch's `NOOP` + `existing_id`.
 */
export function learnDecision(
  engram: { id: string; write_count?: number },
  plur?: { reinforcementOf?(e: object): { existing_id: string; existing_statement: string; swallowed: string } | null },
):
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
 * `learn.reinforce_exact`. Core's own default stays off.
 */
export const MCP_REINFORCE_EXACT_DEFAULT = true

export const PIN_REQUEST_NOTE =
  'Stored UNPINNED: on this install pinning is reserved for the owner (pinning.agents: request). '
  + 'A pin request was recorded; the owner reviews it with `plur pin review`. Do not retry the pin, '
  + 'and tell the user it is waiting for their approval.'

export function pinRequestReply(engram: unknown): Record<string, unknown> {
  const request = pinRequestOf(engram as never)
  return request ? { pinned: false, pin_request: request, pin_note: PIN_REQUEST_NOTE } : {}
}

export function pinDeniedReply(err: PinDeniedError): Record<string, unknown> {
  return { success: false, error: 'pin_denied', note: err.message }
}

/**
 * Composition feedback on a written engram.
 *
 * Not a length warning: naming WHICH field each excess span belongs to is
 * actionable, a bare character count is not. Reported after the write, never
 * blocking it — the same posture as dedup.near_duplicates.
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

/**
 * What a not-yet-stored pinned engram will cost in the pinned set, in tokens —
 * for plur_learn_batch's per-item quota walk.
 */
export function _estimatePinnedCost(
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
 * Why an auto-route candidate was refused, in words. Core refuses two kinds
 * alike (`refusedShared`): a SHARED scope, and a PERSONAL scope backed by a
 * remote store that is not verifiably the user's own `/me` namespace.
 */
export function describeRefusedRoute(scope: string): { kind: 'shared' | 'remote-personal'; what: string; rule: string } {
  return isSharedScope(scope)
    ? { kind: 'shared', what: `the shared scope "${scope}"`, rule: 'unscoped writes are never auto-routed into a shared store' }
    : {
        kind: 'remote-personal',
        what: `"${scope}", a personal scope on a remote store that is not verified as your own namespace (its /me identity is unknown or belongs to another user)`,
        rule: 'unscoped writes are never auto-routed into a remote personal namespace that is not verifiably yours',
      }
}

/** plur_status's `folder_map` field: present only when the map is broken. */
export function folderMapStatus(root: string): { folder_map?: Record<string, unknown> } {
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
 * A store error without the file's contents. A YAML parse error carries a
 * code frame — the lines around the fault, which are engram statements — and
 * plur_status is an admin tool that answers in a folder where PLUR is off.
 * Keep the first line (what went wrong, and the line and column).
 */
export function redactStoreErrors(errors: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(errors).map(([k, v]) => [k, String(v).split('\n', 1)[0].slice(0, 300)]))
}

/**
 * remote-only folder: refuse a tool that reads or writes a file of this
 * machine's store directly, past the bound Plur instance.
 */
export function refuseLocalFileInRemoteOnly(plur: Plur, what: string): void {
  const ro = plur.remoteOnlyFolder()
  if (!ro) return
  throw new RemoteOnlyWriteError(ro.folder, ro.scope, undefined, ro.blocked ? 'blocked' : 'local-store', ro.blocked ?? what)
}

/**
 * remote-only folder: refuse a tool that would send memories to a model the
 * caller names. That model is not the folder's team server, so nothing is
 * sent; the refusal comes before any memory is read.
 */
export function refuseModelInRemoteOnly(plur: Plur, tool: string): void {
  if (!plur.remoteOnlyFolder()) return
  throw new Error(`This folder is remote-only: its memory goes only to its team server, and ${tool} would send ` +
    'memories to the model you named, so nothing was sent. Run it outside the remote-only folder.')
}

/** The session-end upload outlived its 20 s budget; the upload itself is not cancelled. */
export class AnchorTimeout extends Error {
  constructor() { super('the gateway did not answer within 20 s') }
}

/** How a session-end upload reports its notary: a claim checked against the expected address only. */
export function notaryFields(rec: { signer?: string; timestamp?: string; signature_pending?: boolean }, gatewayUrl: string | undefined): Record<string, unknown> {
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
 * Report the id in the form plur_recall hands back, so a caller that records
 * what it just learned and passes it to plur_feedback / plur_forget holds an
 * id shape the read side actually produces. Outbox and held saves stay local-form.
 */
export function savedReadId(engram: Engram, plur: Plur, isOutbox: boolean): string {
  return isOutbox || heldBy(engram) ? engram.id : plur.readIdFor(engram)
}

/**
 * Every completed save reply always carries where it went (plur_learn,
 * its local fallback, and plur_learn_batch).
 */
export function deliveryFields(
  delivered: ReturnType<Plur['deliveryOf']>,
  opts: { includeHost?: boolean; includeTopWarning?: boolean } = {},
): Record<string, unknown> {
  return {
    delivery: delivered.delivery,
    destination: delivered.destination,
    ...(opts.includeHost && delivered.host ? { delivered_to: delivered.host } : {}),
    ...(opts.includeHost && delivered.server_id ? { server_id: delivered.server_id } : {}),
    ...(opts.includeHost && delivered.held_for_review ? { held_for_review: true } : {}),
    ...(delivered.reason ? { delivery_reason: delivered.reason, delivery_reason_code: delivered.reason_code } : {}),
    ...(delivered.warning
      ? (opts.includeTopWarning ? { delivery_warning: delivered.warning, warning: delivered.warning } : { delivery_warning: delivered.warning })
      : {}),
  }
}

/** Scopes that declare covers[] metadata, used by the missing-domain nudge. */
export function coversScopeNames(plur: Plur): string[] {
  try {
    return plur.listScopeMetadata()
      .filter(md => (md.covers?.length ?? 0) > 0)
      .map(md => md.scope)
  } catch {
    return []
  }
}

/**
 * Flush the remote-write outbox without swallowing errors; returns both the
 * raw result/error and the standard `{ outbox?, outbox_error?, outbox_warning? }`
 * response fragment shared by plur_sync and plur_session_start.
 */
export async function flushOutboxWithReport(
  plur: Plur,
  formatWarnings: (warnings: string[]) => string[] = w => w,
): Promise<{
  result?: { flushed: number; failed: number; expired_warnings: string[] }
  error?: string
  fields: Record<string, unknown>
}> {
  let result: { flushed: number; failed: number; expired_warnings: string[] } | undefined
  let error: string | undefined
  try {
    result = await plur.flushOutbox()
  } catch (err) {
    // SURFACED, not swallowed: without this a failed flush would be
    // indistinguishable from one with nothing to flush.
    error = (err as Error).message
  }
  const fields: Record<string, unknown> = {
    ...(result && (result.flushed > 0 || result.failed > 0) ? {
      outbox: {
        flushed: result.flushed,
        pending: result.failed,
        warnings: formatWarnings(result.expired_warnings),
      },
    } : {}),
    ...(error ? {
      outbox_error: error,
      outbox_warning:
        `The outbox flush failed — ${error}. Engrams routed to a remote store are `
        + `still queued locally and were NOT pushed. They retry on the next session_start or plur_sync.`,
    } : {}),
  }
  return { result, error, fields }
}

function formatEpistemicPrefix(epistemic: Engram['epistemic']): string {
  if (!epistemic || typeof epistemic !== 'object' || typeof epistemic.status !== 'string' || epistemic.status === 'confirmed') return ''
  const cause = epistemic.status === 'falsified' && typeof epistemic.failure_cause === 'string' && epistemic.failure_cause.trim()
    ? `: ${collapseLineTerminators(epistemic.failure_cause)}`
    : ''
  return `[${collapseLineTerminators(epistemic.status).toUpperCase()}${cause}] `
}

function formatMeasuredAnnotation(measuredUnder: Engram['measured_under']): string {
  if (!measuredUnder || typeof measuredUnder !== 'object' || Array.isArray(measuredUnder)) return ''
  const pairs = Object.entries(measuredUnder)
    .filter(([, v]) => v != null)
    .map(([k, v]) => `${collapseLineTerminators(k)}=${collapseLineTerminators(typeof v === 'object' ? JSON.stringify(v) : String(v))}`)
  return pairs.length > 0 ? ` [measured under: ${pairs.join(', ')}]` : ''
}

/** Format one recalled engram for both keyword and hybrid recall replies. */
export function formatRecallItem(e: Engram): Record<string, unknown> {
  const extra: Record<string, unknown> = {}
  if (e.measured_under) extra.measured_under = e.measured_under
  if (e.contraindications?.length) extra.contraindications = e.contraindications
  if (e.verticals) extra.verticals = e.verticals
  if (e.epistemic) extra.epistemic = e.epistemic
  if (e.reconsider_when?.length) extra.reconsider_when = e.reconsider_when
  return {
    // The id plur_learn returned for this engram: a team row keeps its store
    // prefix (`ENG-<PREFIX>-…`), so it never shares an id with a local engram
    // minted the same day.
    id: e.id,
    statement: formatEpistemicPrefix(e.epistemic) + e.statement + serveMarkText(e) + formatMeasuredAnnotation(e.measured_under),
    type: e.type,
    scope: e.scope,
    domain: e.domain,
    retrieval_strength: e.activation.retrieval_strength,
    // SAME FACT, not same record. A stable SHA-256 of the normalized statement.
    content_hash: e.content_hash,
    ...extra,
    ...serveMarkFields(e),
  }
}

/**
 * Render injection sections for plur_session_start (both hybrid and BM25
 * fallback). CONSTRAINTS FIRST — deliberate, do not reorder.
 */
export function formatSessionInjectBlock(
  result: InjectionResult,
): { text: string; count: number; injected_ids: string[] } | null {
  if (result.count <= 0) return null
  const lines: string[] = []
  if (result.constraints) lines.push('## CONSTRAINTS\n', result.constraints)
  if (result.directives) lines.push('\n## DIRECTIVES\n', result.directives)
  if (result.consider) lines.push('\n## ALSO CONSIDER\n', result.consider)
  if (result.omitted_pinned?.length) {
    lines.push(
      '\n## PINNED, NOT LOADED\n',
      `${result.omitted_pinned.length} pinned engram(s) did not fit this injection: `
      + `${result.omitted_pinned.map(o => o.id).join(', ')}. `
      + 'Treat them as unread, not as absent — recall one explicitly if the task touches it.',
    )
  }
  return { text: lines.join('\n'), count: result.count, injected_ids: result.injected_ids }
}

/** Format the common fields of plur_inject (keyword and hybrid). */
export function formatInjectResponse(
  result: InjectionResult,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    // Constraints first, as in plur_session_start: prohibitions are read first.
    constraints: result.constraints,
    directives: result.directives,
    consider: result.consider,
    count: result.count,
    tokens_used: result.tokens_used,
    injected_ids: result.injected_ids,
    ...extensionFields(result),
    ...extra,
    ...(result.warnings ? { warnings: result.warnings } : {}),
    ...(result.omitted_pinned?.length ? { omitted_pinned: result.omitted_pinned } : {}),
  }
}
