/**
 * Server-authoritative remote recall: one live, timeout-bounded `POST {host}/api/v1/recall`
 * per (url, token) group, merged with local results. NO disk caching of remote engrams; unreachable → local-only + loud degradation.
 * - States: timeout/unreachable count toward the breaker (3 → 5 min skipped_cooldown); 401 auth_expired;
 *   two consecutive 403s forbidden (one is unreachable); 404 unsupported 10 min; 429 honours Retry-After; 422 is neutral.
 * - Breaker, cooldown and 404 TTL are per HOST; 403 streak and 429 per CREDENTIAL. Persisted under the
 *   file lock in `<root>/cache/remote-health.json` (hooks are one-shot); tokens only as truncated hashes.
 * - Dial only relevant scopes (see `Plur._remoteRecallHosts`): same org; a personal `user:` scope dials only the
 *   store entry whose scope equals it exactly, never another user's and never wider; no context → zero calls. `dial: always|never` per store and `PLUR_REMOTE_RECALL=off` override.
 */

import { z } from 'zod'
import type { Engram } from './schemas/engram.js'
import { authenticatedFetch, RemoteConfigurationError, RemoteRequestError } from './store/authenticated-fetch.js'
import { outOfScopeMessage, normalizeEndpointUrl, nestValidity, salvageRemoteRow, safeOrigin, readBodyCapped } from './store/remote-store.js'
import { isScopeWithin, isSharedScope } from './scope-util.js'
import { namespaceEngramId } from './engrams.js'
import { logger } from './logger.js'
import { enterpriseRecoveryHint } from './save-destination.js'
import {
  BREAKER_COOLDOWN_MS, BREAKER_FAILURE_THRESHOLD, BREAKER_HALF_OPEN_AFTER_MS,
  CLIENT_SLOW_STREAK_LIMIT, HOOK_HEADER_REPEAT_MS, PROBE_CLEARABLE_STATES,
  RATE_LIMIT_DEFAULT_COOLDOWN_MS, RATE_LIMIT_MAX_COOLDOWN_MS, REMOTE_STATUS_TTL_MS,
  UNSUPPORTED_TTL_MS,
  claimHalfOpenTrial, cooldownOpenedAt, isHostInCooldown, isLegacyRateLimitCooldown,
  persistHostChanges, readRemoteHealth, recordWriteOutcome, remoteHealthPath,
  tokenHealthKey, withRemoteHealthLock, writeRemoteHealth,
  type HostHealth, type RemoteHealthFile, type RemoteHostState, type RemoteStoreStatusEntry, type TokenHealth,
} from './remote-health.js'

export {
  BREAKER_COOLDOWN_MS, BREAKER_FAILURE_THRESHOLD, BREAKER_HALF_OPEN_AFTER_MS,
  CLIENT_SLOW_STREAK_LIMIT, HOOK_HEADER_REPEAT_MS, PROBE_CLEARABLE_STATES,
  RATE_LIMIT_DEFAULT_COOLDOWN_MS, RATE_LIMIT_MAX_COOLDOWN_MS, REMOTE_STATUS_TTL_MS,
  UNSUPPORTED_TTL_MS,
  isHostInCooldown, readRemoteHealth, recordWriteOutcome, remoteHealthPath, tokenHealthKey,
  type HostHealth, type RemoteHealthFile, type RemoteHostState, type RemoteStoreStatusEntry, type TokenHealth,
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Hard cap on the query text sent to a remote host — same privacy rationale
 * as the hook's task truncation (hook-inject.ts): retrieval only needs enough
 * signal to rank candidates; the rest is privacy bleed of pasted secrets or
 * proprietary content.
 */
export const MAX_REMOTE_QUERY_CHARS = 1000

/** Hard cap on a remote response body — prevents OOM/stall from a
 *  misconfigured or adversarial server returning multi-megabyte JSON. */
export const MAX_REMOTE_RESPONSE_BYTES = 128 * 1024

/** Default per-call budget. MCP recall keeps this; the hook passes 1500 ms,
 *  session_start warm passes {@link WARM_REMOTE_RECALL_TIMEOUT_MS}.
 *  `PLUR_REMOTE_RECALL_TIMEOUT_MS` wins. */
export const DEFAULT_REMOTE_RECALL_TIMEOUT_MS = 2000

/** Warm-up budget for the first remote call a process makes: client
 *  cold-start work can push it past the normal budget while the server
 *  answers in milliseconds. Passed by MCP session_start and by the first
 *  remote recall in a `plur recall` process.
 *  `PLUR_REMOTE_RECALL_TIMEOUT_MS` wins. */
export const WARM_REMOTE_RECALL_TIMEOUT_MS = 5000

/**
 * End-to-end deadline for one recall call, covering the local pipeline and the
 * post-recall bookkeeping write (which can wait up to 180 s for the store
 * lock) as well as the remote leg. A recall returns
 * within this deadline with whatever is ready and says what is missing.
 * `PLUR_RECALL_DEADLINE_MS` overrides it.
 */
export const DEFAULT_RECALL_DEADLINE_MS = 10_000

/**
 * How long a recall waits for the store lock before it skips its freshness
 * bookkeeping. The bookkeeping (frequency, last_accessed, co-access
 * edges) is not the answer to the read; a read must not queue behind a writer
 * for it. Uncontended, the lock is taken in milliseconds and nothing changes.
 */
export const RECALL_BOOKKEEPING_LOCK_WAIT_MS = 500

/** How long before a recall's deadline the remote leg aborts the requests
 *  still in flight, so their outcome is recorded before the reply. */
const DEADLINE_ABORT_LEAD_MS = 25

/** Resolve the effective recall deadline: env override → caller value → default. */
export function resolveRecallDeadlineMs(
  callerMs?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const envMs = parseInt(env.PLUR_RECALL_DEADLINE_MS ?? '', 10)
  if (Number.isFinite(envMs) && envMs > 0) return envMs
  if (typeof callerMs === 'number' && callerMs > 0) return callerMs
  return DEFAULT_RECALL_DEADLINE_MS
}

/** How often {@link startBudgetTimer} samples the event loop to tell elapsed
 *  time apart from time this process spent unable to service I/O. */
export const BUDGET_TICK_MS = 50

/**
 * Ceiling on the extra wall time a request may earn back from event-loop
 * starvation (see {@link startBudgetTimer}).
 *
 * Absolute rather than a multiple of the budget: the hook path runs inside a
 * user's prompt with a 1500 ms budget, and a multiplier would let a starved
 * process stretch that into something a human notices. Credit is only ever
 * earned while the loop is genuinely blocked — during which the caller is
 * already waiting on that local work — so the practical worst case is bounded
 * by the local work, not by this constant.
 */
export const MAX_STARVATION_CREDIT_MS = 5000

/**
 * {@link startBudgetTimer}: a timeout that counts time the request was actually
 * SERVICED. Local work (e.g. BGE embedder init) blocks the event loop, and a
 * plain timer would charge that to the host, so the breaker parks healthy
 * hosts on cold hook calls. Ticks every {@link BUDGET_TICK_MS}; late ticks are
 * credited back, capped by {@link MAX_STARVATION_CREDIT_MS}. Returns a cancel function.
 */
/** Why a {@link startBudgetTimer} fired. */
export interface BudgetExpiry {
  /** Extra wall time credited back because this process's loop was blocked. */
  creditMs: number
  /** Wall time since the timer started. */
  wallMs: number
  /**
   * True when the timer fired (at the wall-clock hard cap) BEFORE the request
   * had its full serviced budget — the time was lost to this process's own
   * blocked event loop, not to the host. Such a timeout is `client_slow` and
   * is never counted against the host's breaker.
   */
  clientSlow: boolean
}

export function startBudgetTimer(
  budgetMs: number,
  onExpire: (info: BudgetExpiry) => void,
  opts: { tickMs?: number; maxCreditMs?: number; now?: () => number } = {},
): () => void {
  const now = opts.now ?? Date.now
  const tickMs = Math.max(1, opts.tickMs ?? BUDGET_TICK_MS)
  const maxCredit = Math.max(0, opts.maxCreditMs ?? MAX_STARVATION_CREDIT_MS)
  const started = now()
  let last = started
  let credit = 0
  /** All blocked time observed, uncapped — tells a client-side expiry apart:
   *  `credit` stops at the cap, the loop does not stop blocking. */
  let blocked = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let done = false
  /** The delay the pending tick was scheduled for — a late tick is measured
   *  against it, not against the full `tickMs`. */
  let scheduled = tickMs

  const schedule = (): void => {
    if (done) return
    const serviced = (now() - started) - credit
    const remaining = Math.max(1, Math.min(tickMs, budgetMs - serviced))
    scheduled = remaining
    timer = setTimeout(tick, remaining)
    // Never hold the process open on account of a timeout sampler.
    ;(timer as { unref?: () => void }).unref?.()
  }

  const tick = (): void => {
    if (done) return
    const t = now()
    // Anything beyond the interval we asked for is time the loop was busy
    // elsewhere — the request was not being serviced, so it is not charged.
    const overshoot = Math.max(0, (t - last) - scheduled)
    blocked += overshoot
    credit = Math.min(maxCredit, credit + overshoot)
    last = t
    const wall = t - started
    if ((wall - credit) >= budgetMs || wall >= budgetMs + maxCredit) {
      done = true
      // Client-side when the time the request was actually serviced — wall
      // time minus ALL blocked time — is still short of the budget: the
      // budget ran out on this process's loop, not on the host.
      onExpire({ creditMs: credit, wallMs: wall, clientSlow: (wall - blocked) < budgetMs })
      return
    }
    schedule()
  }

  schedule()
  return () => { done = true; if (timer) clearTimeout(timer) }
}

/**
 * Wait for `p` until the epoch-ms `deadlineAt`. Never rejects: a
 * rejection reads as `{ done: true, error }`. The promise keeps running when
 * the deadline wins — callers that abandon it must not need its result.
 */
export async function settleBy<T>(
  p: Promise<T>,
  deadlineAt: number,
): Promise<{ done: true; value?: T; error?: unknown } | { done: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<{ done: false }>(resolve => {
    timer = setTimeout(() => resolve({ done: false }), Math.max(0, deadlineAt - Date.now()))
  })
  try {
    return await Promise.race([
      p.then(value => ({ done: true as const, value }), error => ({ done: true as const, error })),
      timeout,
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// Env knobs
// ---------------------------------------------------------------------------

/** `PLUR_REMOTE_RECALL=off|0|false` (client convention) kills the remote
 *  recall leg entirely — zero fetches, zero new latency. */
export function isRemoteRecallDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.PLUR_REMOTE_RECALL ?? '').trim().toLowerCase()
  return v === 'off' || v === '0' || v === 'false'
}

/** Resolve the effective per-call timeout: env override → caller value →
 *  default. Mirrors the hook's PLUR_HOOK_CEILING_MS env-override precedent. */
export function resolveRemoteRecallTimeoutMs(
  callerMs?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const envMs = parseInt(env.PLUR_REMOTE_RECALL_TIMEOUT_MS ?? '', 10)
  if (Number.isFinite(envMs) && envMs > 0) return envMs
  if (typeof callerMs === 'number' && callerMs > 0) return callerMs
  return DEFAULT_REMOTE_RECALL_TIMEOUT_MS
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One host's part in one recall call. */
export interface RecallRemoteHostReport {
  host: string
  state: RemoteHostState
  ms: number
  count: number
  /** The ids (namespaced, as in the results) of the rows THIS host returned,
   *  listed before rows from several hosts are merged: one server's ids can
   *  equal another's, and the merged results keep the first host's row. The
   *  only per-host attribution a caller gets. */
  ids: string[]
  detail?: string
  /** Rows it sent from a scope it was not asked for; they were dropped. */
  out_of_scope?: number
}

/**
 * What the remote (server) leg did on ONE recall call. Unlike
 * `remote_stores` / {@link RemoteStoreStatusEntry}, which report the latest
 * outcome per host for the whole process, this describes this call only.
 * `state` is `ok` when every dialed host answered, the first non-ok host's
 * state otherwise, and `not_dialed` when no host was dialed (no store
 * configured or implicated, `remote: false`, or the kill-switch).
 */
export interface RecallRemoteReport {
  state: RemoteHostState | 'not_dialed'
  hosts: RecallRemoteHostReport[]
  /** Set when hosts were implicated but the query was kept on this machine
   *  because it matched a category the dialed scopes forbid (state stays
   *  `not_dialed`). Categories only, never the matched text. */
  skipped?: RecallRemoteSkip
}

/** Why a recall did not dial its implicated hosts. */
export interface RecallRemoteSkip {
  reason: 'sensitive_query'
  categories: Array<'secrets' | 'infra'>
}

/** Build the per-call report from host outcomes. */
export function buildRecallRemoteReport(outcomes: HostRecallOutcome[]): RecallRemoteReport {
  const hosts: RecallRemoteHostReport[] = outcomes.map(o => ({
    host: normalizeEndpointUrl(o.url),
    state: o.state,
    ms: o.ms,
    count: o.count,
    ids: o.ids ?? [],
    ...(o.detail ? { detail: o.detail } : {}),
    ...(o.out_of_scope ? { out_of_scope: o.out_of_scope } : {}),
  }))
  if (hosts.length === 0) return { state: 'not_dialed', hosts }
  return { state: hosts.find(h => h.state !== 'ok')?.state ?? 'ok', hosts }
}

export interface HostRecallOutcome {
  url: string
  state: RemoteHostState
  /** Wall time spent on this host (0 when skipped without a fetch). */
  ms: number
  /** Rows accepted from this host after validation + scope guard. */
  count: number
  /** Their namespaced ids, in this host's order (absent: none accepted). */
  ids?: string[]
  /** Server-reported mode that ACTUALLY ran (envelope `mode`). */
  mode?: string
  /** Server-reported: the semantic (vector) leg actually ran. */
  vector?: boolean
  /** Requested scope selectors the server silently narrowed away. */
  dropped_scopes?: string[]
  /** Rows this host sent from a scope it was not asked for; they were dropped. */
  out_of_scope?: number
  /** Bounded diagnostic detail (never server-controlled free text). */
  detail?: string
}

/** One (url, token) endpoint group to dial, with the RELEVANT granted-scope
 *  subset (already dialing-filtered by the caller) and the store entries for
 *  deterministic row→entry namespacing (config order). */
export interface RemoteRecallHost {
  url: string
  token: string
  /** Scopes to request from this host — the dialed relevant subset. */
  scopes: string[]
  /** Store entries (config order) backing those scopes — the caller passes
   *  the DIALED entries only. Rows map to the FIRST dialed entry whose scope
   *  contains the row's scope; `global` rows map to the first DIALED entry.
   *  This is not what `_loadSecondaryAndPacks` does: that leg narrows a
   *  `global` row into EVERY store entry whose load returned it, so a global
   *  row has one load-leg id per such entry and the recall-leg id matches the
   *  one for this host's first dialed entry. */
  entries: Array<{ scope: string }>
}

export interface RemoteRecallResult {
  /** Validated, scope-guarded, namespaced rows across all hosts (deduped by
   *  namespaced id — first host wins, scores max-merged). */
  engrams: Engram[]
  /** Per-namespaced-id relevance in [0,1]: the server's per-response score
   *  when present, else rank-mapped within that host's accepted rows. */
  scores: Map<string, number>
  outcomes: HostRecallOutcome[]
}

export interface RemoteRecallOptions {
  /** Total per-host budget (headers + body). */
  timeoutMs?: number
  /** Connect-phase budget (until response headers). Must be shorter than the
   *  total budget so a blackholed route fails fast. Default: 2/3 of total. */
  connectTimeoutMs?: number
  limit?: number
  /** Health-state file path (default `<PLUR_PATH|~/.plur>/cache/remote-health.json`). */
  statePath?: string
  now?: () => number
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
  /** Starvation-credit ceiling for the budget timers (default
   *  {@link MAX_STARVATION_CREDIT_MS}); a test seam. */
  maxStarvationCreditMs?: number
  /**
   * The recall's end-to-end deadline (epoch ms). Requests still in
   * flight are aborted just before it and reported `timeout` with detail
   * `recall_deadline` — without counting against the host's breaker, since
   * the recall's deadline is not the host's budget. Hosts that answered keep
   * their rows and outcomes. The call resolves by this time even when a
   * request ignores its abort signal.
   */
  deadlineAt?: number
}

// ---------------------------------------------------------------------------
// Org extraction for the dialing rule
// ---------------------------------------------------------------------------

/**
 * The org segment of a SHARED scope: `project:plur/plur-ai/enterprise` →
 * `plur`; `group:acme/eng` → `acme`; `group:test` → `test`. Personal-family
 * scopes (and `public`, which has no org) → null. Lower-cased for comparison
 * (scope prefixes are case-folded elsewhere too; stored values untouched).
 */
export function scopeOrg(scope: string | undefined): string | null {
  if (!scope || !isSharedScope(scope)) return null
  const colon = scope.indexOf(':')
  if (colon < 0) return null // bare 'public' — no org segment
  const org = scope.slice(colon + 1).split(/[/:]/)[0]?.trim().toLowerCase()
  return org || null
}

// ---------------------------------------------------------------------------
// Envelope validation
// ---------------------------------------------------------------------------

/**
 * Tolerant envelope. Old servers may
 * return a bare envelope without mode/vector/effective_scopes/dropped_scopes
 * — every field beyond `results` is optional, and unknown fields pass
 * through. A bare array body (defensively) coerces to `{results: [...]}`.
 */
const RecallEnvelopeSchema = z.object({
  results: z.array(z.unknown()).default([]),
  count: z.number().optional(),
  mode: z.string().optional(),
  requested_mode: z.string().optional(),
  vector: z.boolean().optional(),
  effective_scopes: z.array(z.string()).optional(),
  dropped_scopes: z.array(z.string()).optional(),
}).passthrough()

// ---------------------------------------------------------------------------
// Row post-processing
// ---------------------------------------------------------------------------

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n))
}

/**
 * Stamp a store row the way a store LOADER does: narrow `global` to the
 * store's scope, namespace the id (idempotently — `namespaceEngramId`), and
 * set the loader markers `_originalId` / `_storeScope`. Any `_`-prefixed key
 * the row itself carried is dropped first: loader markers are the loader's,
 * never the row's. The input is not mutated.
 *
 * Exported so both remote ingestion legs can share ONE rule; the recall leg
 * uses it below.
 */
export function stampStoreRow(e: Engram, storeScope: string): Engram {
  const cloned: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(e as unknown as Record<string, unknown>)) {
    if (!k.startsWith('_')) cloned[k] = v
  }
  if (cloned.scope === 'global') cloned.scope = storeScope
  const originalId = String(cloned.id)
  cloned.id = namespaceEngramId(originalId, storeScope)
  cloned._originalId = originalId
  cloned._storeScope = storeScope
  return cloned as unknown as Engram
}

/** What the server says about its row that carries no weight here; for display. */
export interface ServerMarks { pinned?: true; pinned_tier?: string; commitment?: 'locked' }

/** Links that hide or mark the memory they name. */
const SERVER_LINKS = ['supersedes', 'superseded_by', 'conflicts'] as const

/**
 * A team server's row as it enters this machine's reads (live, cached, by id):
 * stamped, and without the authority only the owner gives.
 * - Its pin and lock move to `_serverMarks`; the row itself is an ordinary `decided` one.
 * - Its replacement and conflict links name rows of its own store: a bare id in
 *   them is the server's id, so it is put in the store's id form, which a
 *   memory of another store does not have.
 * The driver keeps the server's own values, which an update or a pin reads.
 */
export function admitServerRow(e: Engram, storeScope: string): Engram {
  const out = stampStoreRow(e, storeScope) as unknown as Record<string, unknown>
  const marks: ServerMarks = {
    ...(out.pinned === true ? { pinned: true as const } : {}),
    ...(out.pinned === true && typeof out.pinned_tier === 'string' ? { pinned_tier: out.pinned_tier } : {}),
    ...(out.commitment === 'locked' ? { commitment: 'locked' as const } : {}),
  }
  for (const k of ['pinned', 'pinned_tier', 'pinned_priority', 'locked_at', 'locked_reason']) delete out[k]
  if (out.commitment === 'locked') out.commitment = 'decided'
  if (out.relations) {
    const relations = { ...(out.relations as Record<string, unknown>) }
    for (const k of SERVER_LINKS) {
      const ids = relations[k]
      if (Array.isArray(ids)) relations[k] = ids.map(id => namespaceEngramId(String(id), storeScope))
    }
    out.relations = relations
  }
  // Served by a url store. Set after the stamp, which drops `_`-prefixed keys the row ships.
  out._fromRemoteStore = true
  if (Object.keys(marks).length > 0) out._serverMarks = marks
  return out as unknown as Engram
}

/** `rows` without the server rows whose id a row from this machine (in `rows` or `local`) already has. */
export function withoutShadowingRows(rows: Engram[], local: readonly Engram[] = rows): Engram[] {
  const fromServer = (e: Engram) => (e as { _fromRemoteStore?: unknown })._fromRemoteStore === true
  const served = new Set<string>()
  for (const e of rows) if (fromServer(e)) served.add(e.id)
  if (served.size === 0) return rows
  const taken = new Set<string>()
  for (const e of local) if (served.has(e.id) && !fromServer(e)) taken.add(e.id)
  return taken.size === 0 ? rows : rows.filter(e => !fromServer(e) || !taken.has(e.id))
}

/**
 * Validate, scope-guard and namespace one host's rows, and derive scores
 * (server score, else rank-mapped). Rows must fall within a DIALED scope;
 * `global` rows are admitted and narrowed, as in `_loadSecondaryAndPacks`.
 * Row→entry mapping is deterministic (first dialed entry in config order), or
 * RRF dedup splits and feedback misroutes. Rows get `last_accessed = today`
 * and `retrieval_strength = server ?? 0.7` so they do not enter ranking mid-decay.
 */
function processHostRows(
  rawRows: unknown[],
  host: RemoteRecallHost,
  today: string,
): { engrams: Engram[]; scores: Map<string, number>; outOfScope: number } {
  let outOfScope = 0
  const dialed = new Set(host.scopes)
  const dialedEntries = host.entries.filter(e => dialed.has(e.scope))
  const accepted: Array<{ engram: Engram; serverScore: number | undefined }> = []

  for (const raw of rawRows) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    // Rows are top-level engrams per the recall envelope; tolerate the DB-row
    // shape {id, scope, status, data} some surfaces emit (same reshape rule
    // as RemoteStore: authoritative columns win over `data`).
    const candidate = (r.data && typeof r.data === 'object' && !('statement' in r))
      ? { ...(r.data as Record<string, unknown>), id: r.id, scope: r.scope, status: r.status }
      : r
    // Schema-drift salvage — same rule as RemoteStore.reshape (shared helper):
    // an engram whose only problem is a drifted optional field stays in
    // recall, minus that field, instead of silently vanishing.
    const salvaged = salvageRemoteRow(candidate as Record<string, unknown>, { url: host.url, rowId: (candidate as Record<string, unknown>).id })
    if (!salvaged) {
      const safeId = String((candidate as Record<string, unknown>).id ?? '').replace(/[^\w:./-]/g, '?').slice(0, 64)
      logger.debug(`[plur:remote-recall] ${safeOrigin(host.url)} returned a malformed row (id="${safeId}") — dropped`)
      continue
    }
    nestValidity(salvaged.data, r.created_at)
    const e = salvaged.data as unknown as Engram
    // Scope guard with explicit global admission.
    const entry = e.scope === 'global'
      ? dialedEntries[0]
      : dialedEntries.find(en => isScopeWithin(e.scope, en.scope))
    if (!entry) {
      logger.debug(`[plur:remote-recall] ${safeOrigin(host.url)} row ${e.id} outside dialed scopes (${e.scope}) — dropped`)
      outOfScope++
      continue
    }
    const cloned = admitServerRow(e, entry.scope) as any
    // The injection scorer iterates `tags` unguarded — a row without them
    // must not throw at scoring time.
    if (!Array.isArray(cloned.tags)) cloned.tags = []
    // Activation normalization — synthesized-fresh. The raw `...act` spread
    // goes FIRST: spread after the type-guarded defaults, it would overwrite
    // them with the very server values they guard (e.g. a string
    // `storage_strength` reaching ranking arithmetic). Unmodelled keys still
    // pass through.
    const act = (cloned.activation && typeof cloned.activation === 'object') ? cloned.activation : {}
    cloned.activation = {
      ...act,
      storage_strength: typeof act.storage_strength === 'number' ? act.storage_strength : 1.0,
      frequency: typeof act.frequency === 'number' ? act.frequency : 0,
      retrieval_strength: typeof act.retrieval_strength === 'number' ? act.retrieval_strength : 0.7,
      last_accessed: today,
    }
    const serverScore = typeof (r as any).score === 'number' && Number.isFinite((r as any).score)
      ? clamp01((r as any).score)
      : undefined
    // The wire `score` is response metadata, not engram data — don't let it
    // masquerade as an engram field downstream.
    delete cloned.score
    accepted.push({ engram: cloned as Engram, serverScore })
  }

  const n = accepted.length
  const scores = new Map<string, number>()
  const engrams: Engram[] = []
  for (let i = 0; i < n; i++) {
    const { engram, serverScore } = accepted[i]
    // Rank-mapped fallback when the server sent no score: top row → 1.0,
    // monotonically decreasing, matching the server contract's shape.
    scores.set(engram.id, serverScore ?? (n - i) / n)
    engrams.push(engram)
  }
  if (outOfScope > 0) logger.warning(outOfScopeMessage(host.url, outOfScope))
  return { engrams, scores, outOfScope }
}

function parseRetryAfterMs(header: string | null, now: number): number | null {
  if (!header) return null
  const secs = parseInt(header, 10)
  if (Number.isFinite(secs) && String(secs) === header.trim()) return Math.max(0, secs * 1000)
  const date = Date.parse(header)
  if (Number.isFinite(date)) return Math.max(0, date - now)
  return null
}

// ---------------------------------------------------------------------------
// remoteRecall
// ---------------------------------------------------------------------------

/**
 * Dial every host in parallel (`Promise.allSettled`), each within its own
 * AbortController budget (connect-phase budget shorter than total), and
 * return validated/namespaced rows + per-host outcomes. Never throws; never
 * blocks past the budget (nor past `opts.deadlineAt`). Health state is read
 * once at entry; at exit only the fields this call changed, for the hosts it
 * dialed, are written — against the current file, under the file lock (see
 * {@link persistHostChanges}) — so concurrent processes don't lose each
 * other's updates.
 */
export async function remoteRecall(
  hosts: RemoteRecallHost[],
  query: string,
  opts: RemoteRecallOptions = {},
): Promise<RemoteRecallResult> {
  const env = opts.env ?? process.env
  if (hosts.length === 0 || isRemoteRecallDisabled(env)) {
    return { engrams: [], scores: new Map(), outcomes: [] }
  }
  const timeoutMs = resolveRemoteRecallTimeoutMs(opts.timeoutMs, env)
  const connectMs = opts.connectTimeoutMs ?? Math.max(1, Math.floor(timeoutMs * 2 / 3))
  const now = opts.now ?? Date.now
  const fetchImpl = opts.fetchImpl ?? fetch
  const timerOpts = opts.maxStarvationCreditMs !== undefined ? { maxCreditMs: opts.maxStarvationCreditMs } : {}
  const statePath = opts.statePath ?? remoteHealthPath(env)
  const health = readRemoteHealth(statePath)
  const today = new Date().toISOString().slice(0, 10)
  const truncatedQuery = query.length > MAX_REMOTE_QUERY_CHARS ? query.slice(0, MAX_REMOTE_QUERY_CHARS) : query
  // Each host's entry as read at entry, so the end of the
  // call can persist only what THIS call changed — and only for hosts it
  // actually dialed. A call that did not dial has nothing new to say.
  const snapshots = new Map<string, HostHealth>()
  const dialedKeys = new Set<string>()
  const trialKeys = new Set<string>()
  /** Per host, the fields this call observed directly. */
  const forcedKeys = new Map<string, Set<string>>()
  const force = (key: string, ...fields: string[]) => {
    const set = forcedKeys.get(key) ?? new Set<string>()
    for (const f of fields) set.add(f)
    forcedKeys.set(key, set)
  }
  // The recall deadline aborts what is still in flight.
  const deadlineAt = opts.deadlineAt
  const inflight = new Set<AbortController>()
  let deadlineHit = false

  const dialHost = async (host: RemoteRecallHost): Promise<{
    outcome: HostRecallOutcome
    engrams: Engram[]
    scores: Map<string, number>
  }> => {
    const key = normalizeEndpointUrl(host.url)
    const h: HostHealth = health.hosts[key] ?? {}
    health.hosts[key] = h
    if (!snapshots.has(key)) snapshots.set(key, JSON.parse(JSON.stringify(h)) as HostHealth)
    // Credential state lives under the token's key: hosts sharing a url are
    // dialed in parallel here, and a shared counter would let a healthy token
    // reset a revoked token's streak, two tokens' single 403s add up to a
    // revocation, and one token's 429 park the other.
    delete h.forbidden_count
    const tokens = h.tokens ?? (h.tokens = {})
    const tk = tokenHealthKey(host.token)
    const th: TokenHealth = tokens[tk] ?? (tokens[tk] = {})
    const t0 = now()
    const finish = (state: RemoteHostState, extra: Partial<HostRecallOutcome> = {},
      rows: { engrams: Engram[]; scores: Map<string, number> } = { engrams: [], scores: new Map() },
    ) => {
      h.last_state = state
      h.updated_at = now()
      return {
        outcome: { url: host.url, state, ms: now() - t0, count: rows.engrams.length, ids: rows.engrams.map(e => e.id), ...extra },
        engrams: rows.engrams,
        scores: rows.scores,
      }
    }
    /** This dial is a cooldown's one trial read. */
    let trial = false
    const openBreaker = () => {
      h.cooldown_until = now() + BREAKER_COOLDOWN_MS
      h.cooldown_opened_at = now()
      delete h.half_open_trial_at
      h.failures = 0
    }
    /** The host answered below 500: a trial read closes the breaker, since the
     *  breaker is about reachability. A status that still counts as a failure
     *  (an unclassified 4xx) re-opens it below, as any failed trial does. */
    const closeBreakerIfTrial = () => {
      if (!trial) return
      h.cooldown_until = 0
      delete h.cooldown_opened_at
      delete h.half_open_trial_at
      force(key, 'cooldown_until', 'cooldown_opened_at', 'half_open_trial_at')
    }
    const networkFailure = (state: 'timeout' | 'unreachable', detail?: string) => {
      h.failures = (h.failures ?? 0) + 1
      // Any observed non-403 response/failure breaks a 403 streak — the
      // forbidden threshold means 2 CONSECUTIVE 403s, not 2 total.
      th.forbidden_count = 0
      // A failed trial re-opens the breaker for a full cooldown at once.
      if (trial || h.failures >= BREAKER_FAILURE_THRESHOLD) openBreaker()
      return finish(state, detail ? { detail } : {})
    }

    if ((th.rate_limited_until ?? 0) > t0) return finish('skipped_cooldown')
    if ((h.cooldown_until ?? 0) > t0) {
      // A legacy host-wide 429 cooldown is honoured to the end — Retry-After
      // is the server's own instruction, not a reachability guess.
      if (isLegacyRateLimitCooldown(h)) return finish('skipped_cooldown')
      // A trial that could not be dialed anyway would burn the cooldown's one
      // trial on nothing.
      if ((h.unsupported_until ?? 0) > t0) return finish('skipped_cooldown')
      const openedAt = cooldownOpenedAt(h)
      const due = t0 - openedAt >= BREAKER_HALF_OPEN_AFTER_MS
        && (h.half_open_trial_at ?? -Infinity) < openedAt
      if (!due) return finish('skipped_cooldown')
      const claim = claimHalfOpenTrial(statePath, key, t0)
      if (claim.result === 'denied') return finish('skipped_cooldown')
      const snap = snapshots.get(key)!
      if (claim.result === 'free') {
        // The cooldown ended or a save cleared it meanwhile: take the file's
        // view of the breaker, so this call neither restores the cooldown nor
        // treats an ordinary dial as a trial.
        for (const f of ['cooldown_until', 'cooldown_opened_at', 'half_open_trial_at', 'failures'] as const) {
          const v = claim.current?.[f]
          if (v === undefined) { delete h[f]; delete snap[f] } else { h[f] = v; snap[f] = v }
        }
      } else {
        trial = true
        trialKeys.add(key)
        // The claim is in the file now; record it as the base, so releasing or
        // clearing it later is a change this call writes.
        h.half_open_trial_at = t0
        snap.half_open_trial_at = t0
      }
    }
    if ((h.unsupported_until ?? 0) > t0) return finish('unsupported', { detail: 'unsupported_ttl' })

    const ctrl = new AbortController()
    dialedKeys.add(key)
    inflight.add(ctrl)
    if (deadlineHit) ctrl.abort()
    // Why the request was aborted, when a budget timer did it.
    let expiry: BudgetExpiry | undefined
    const abortFor = (info: BudgetExpiry) => { expiry ??= info; ctrl.abort() }
    // Starvation-aware: a cold process spends its first
    // seconds initialising the embedder, and a wall-clock timer would abort a
    // request the loop never got round to servicing.
    const cancelOverall = startBudgetTimer(timeoutMs, abortFor, timerOpts)
    let cancelConnect: (() => void) | undefined =
      startBudgetTimer(Math.min(connectMs, timeoutMs), abortFor, timerOpts)
    try {
      const res = await authenticatedFetch(`${key}/api/v1/recall`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          Authorization: `Bearer ${host.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          query: truncatedQuery,
          mode: 'hybrid',
          // Clamp to the server's documented bounds (1..100) — an over-limit
          // request would 400 and feed the breaker for a client-side mistake.
          ...(opts.limit != null ? { limit: Math.min(100, Math.max(1, Math.floor(opts.limit))) } : {}),
          ...(host.scopes.length > 0 ? { scopes: host.scopes } : {}),
          // The server races its embed() against this and
          // degrades to keyword rather than blowing the client budget. Old
          // servers ignore unknown body fields.
          timeout_ms: timeoutMs,
        }),
      }, fetchImpl)
      // Headers arrived — connect phase over; the overall timer still bounds
      // the body read.
      cancelConnect?.()
      cancelConnect = undefined
      // The host answered: a run of client_slow results is over.
      h.client_slow_streak = 0
      force(key, 'client_slow_streak')
      // Any answer below 500 proves the host reachable; a 5xx, and a 4xx other
      // than 401/403/404/422/429, still count as failures below.
      if (res.status < 500) closeBreakerIfTrial()

      if (res.status === 401) {
        h.failures = 0
        th.forbidden_count = 0
        return finish('auth_expired')
      }
      if (res.status === 403) {
        h.failures = 0
        th.forbidden_count = (th.forbidden_count ?? 0) + 1
        // Require 2 CONSECUTIVE 403s before treating as revocation — a
        // transient proxy 403 must not read as auth loss (server-side scope
        // narrowing is silent-with-dropped_scopes, never 403).
        if (th.forbidden_count >= 2) return finish('forbidden')
        return finish('unreachable', { detail: 'http_403_unconfirmed' })
      }
      if (res.status === 404) {
        h.failures = 0
        th.forbidden_count = 0 // a non-403 breaks the consecutive-403 streak
        h.unsupported_until = now() + UNSUPPORTED_TTL_MS
        return finish('unsupported', { detail: 'http_404' })
      }
      if (res.status === 422) {
        // The host answered that the REQUEST was invalid — a refusal, like
        // 401/403/404, not a sign the host is down. Same rule as the write
        // leg: it neither counts toward the per-host breaker nor resets it,
        // so refused recalls cannot park queued writes to every scope on the host.
        th.forbidden_count = 0 // a non-403 breaks the token's consecutive-403 streak
        return finish('unreachable', { detail: 'http_422_refused' })
      }
      if (res.status === 429) {
        h.failures = 0
        th.forbidden_count = 0 // a non-403 breaks the consecutive-403 streak
        const retryMs = parseRetryAfterMs(res.headers.get('retry-after'), now())
        // Per principal: this token cools down, other tokens keep dialing.
        th.rate_limited_until = now() + Math.min(retryMs ?? RATE_LIMIT_DEFAULT_COOLDOWN_MS, RATE_LIMIT_MAX_COOLDOWN_MS)
        return finish('rate_limited')
      }
      if (!res.ok) {
        return networkFailure('unreachable', `http_${res.status}`)
      }

      const text = await readBodyCapped(res, MAX_REMOTE_RESPONSE_BYTES)
      if (text === null) return networkFailure('unreachable', 'oversize')
      let parsedBody: unknown
      try {
        parsedBody = JSON.parse(text)
      } catch {
        return networkFailure('unreachable', 'bad_json')
      }
      if (Array.isArray(parsedBody)) parsedBody = { results: parsedBody }
      const envelope = RecallEnvelopeSchema.safeParse(parsedBody)
      if (!envelope.success) return networkFailure('unreachable', 'bad_envelope')

      h.failures = 0
      th.forbidden_count = 0
      h.cooldown_until = 0
      delete h.cooldown_opened_at
      delete h.half_open_trial_at
      // What this call saw: the host answered in full. Written even where the
      // values look unchanged, so a cooldown another process opened while the
      // request was in flight is closed.
      force(key, 'failures', 'cooldown_until', 'cooldown_opened_at', 'half_open_trial_at')
      const rows = processHostRows(envelope.data.results, host, today)
      const dropped = envelope.data.dropped_scopes
      return finish('ok', {
        ...(envelope.data.mode ? { mode: envelope.data.mode } : {}),
        ...(typeof envelope.data.vector === 'boolean' ? { vector: envelope.data.vector } : {}),
        ...(dropped && dropped.length > 0 ? { dropped_scopes: dropped } : {}),
        ...(rows.outOfScope > 0 ? { out_of_scope: rows.outOfScope } : {}),
      }, rows)
    } catch (err) {
      if (err instanceof RemoteConfigurationError || err instanceof RemoteRequestError) {
        if (trial) delete h.half_open_trial_at
        return finish('misconfigured', { detail: err.message })
      }
      const isAbort = err instanceof Error && err.name === 'AbortError'
      if (isAbort && !expiry && deadlineHit) {
        // The RECALL's deadline, not this host's budget,
        // stopped the request. No evidence about the host either way: the
        // breaker neither counts nor resets, and a trial claim is released.
        if (trial) delete h.half_open_trial_at
        return finish('timeout', { detail: 'recall_deadline' })
      }
      if (isAbort && expiry?.clientSlow) {
        // The budget ran out on this process's blocked event loop
        // before the host had its serviced budget. Not the host's fault: the
        // breaker neither counts nor resets, and a trial claim is released so
        // the next call may try again — unless the run of such results is
        // already longer than CLIENT_SLOW_STREAK_LIMIT: then the
        // host has had its chances, and this counts as a timeout.
        h.client_slow_streak = (h.client_slow_streak ?? 0) + 1
        if (h.client_slow_streak > CLIENT_SLOW_STREAK_LIMIT) return networkFailure('timeout', 'client_slow_streak')
        if (trial) delete h.half_open_trial_at
        return finish('client_slow', { detail: 'event_loop_blocked' })
      }
      h.client_slow_streak = 0
      return networkFailure(isAbort ? 'timeout' : 'unreachable',
        isAbort ? undefined : (err instanceof Error ? err.message.slice(0, 120) : undefined))
    } finally {
      inflight.delete(ctrl)
      cancelConnect?.()
      cancelOverall()
    }
  }

  type HostResult = Awaited<ReturnType<typeof dialHost>>
  const startedAt = now()
  let abortTimer: ReturnType<typeof setTimeout> | undefined
  let stopTimer: ReturnType<typeof setTimeout> | undefined
  let hardStop: Promise<void> | null = null
  if (deadlineAt !== undefined && Number.isFinite(deadlineAt)) {
    abortTimer = setTimeout(() => {
      deadlineHit = true
      for (const c of inflight) c.abort()
    }, Math.max(0, deadlineAt - DEADLINE_ABORT_LEAD_MS - Date.now()))
    // A request that ignores its abort signal still cannot hold the call.
    hardStop = new Promise<void>(resolve => {
      stopTimer = setTimeout(resolve, Math.max(0, deadlineAt - Date.now()))
    })
  }
  const pending = new Set<number>()
  const runs = hosts.map((host, i): Promise<HostResult> => {
    const p = dialHost(host)
    if (!hardStop) return p
    return Promise.race([p, hardStop.then((): HostResult => {
      pending.add(i)
      return {
        outcome: { url: host.url, state: 'timeout', ms: now() - startedAt, count: 0, detail: 'recall_deadline' },
        engrams: [],
        scores: new Map(),
      }
    })])
  })

  const settled = await Promise.allSettled(runs)
  if (abortTimer) clearTimeout(abortTimer)
  if (stopTimer) clearTimeout(stopTimer)
  const outcomes: HostRecallOutcome[] = []
  const engrams: Engram[] = []
  const scores = new Map<string, number>()
  const seen = new Set<string>()
  for (let i = 0; i < settled.length; i++) {
    const s = settled[i]
    if (s.status === 'rejected') {
      // dialHost never throws by construction; belt-and-braces.
      outcomes.push({ url: hosts[i].url, state: 'unreachable', ms: 0, count: 0, detail: 'internal_error' })
      continue
    }
    outcomes.push(s.value.outcome)
    for (const e of s.value.engrams) {
      const sc = s.value.scores.get(e.id) ?? 0
      if (seen.has(e.id)) {
        // Cross-host duplicate (same scope mounted twice) — first host's row
        // wins; boost collisions max-merge.
        scores.set(e.id, Math.max(scores.get(e.id) ?? 0, sc))
        continue
      }
      seen.add(e.id)
      engrams.push(e)
      scores.set(e.id, sc)
    }
  }
  // A host the deadline cut while its request ignored the abort: release a
  // trial claim it held, so the next call may try again.
  for (const i of pending) {
    const key = normalizeEndpointUrl(hosts[i].url)
    if (trialKeys.has(key)) delete health.hosts[key]?.half_open_trial_at
  }
  // Persist, field by field under the file lock, only what this call changed
  // about the hosts it dialed (see persistHostChanges).
  const changes: Array<{ key: string; before: HostHealth; after: HostHealth; forced?: ReadonlySet<string> }> = []
  for (const key of dialedKeys) {
    const after = JSON.parse(JSON.stringify(health.hosts[key] ?? {})) as HostHealth
    const forced = new Set(forcedKeys.get(key) ?? [])
    // last_state is what this call observed, when it observed the host at all.
    if (after.last_state === 'ok') forced.add('last_state')
    changes.push({ key, before: snapshots.get(key) ?? {}, after, forced })
  }
  persistHostChanges(statePath, changes)
  return { engrams, scores, outcomes }
}

// ---------------------------------------------------------------------------
// Degradation string table (per state × per surface)
// ---------------------------------------------------------------------------

interface StatusMessageRenderers {
  mcp: (o: RemoteStoreStatusEntry) => string
  hook: (o: RemoteStoreStatusEntry) => string | null
  doctor: (o: RemoteStoreStatusEntry) => string | null
}

const isEnterpriseAuthFailure = (o: RemoteStoreStatusEntry): boolean =>
  Boolean(o.enterprise && (o.status === 'auth_expired' || o.status === 'forbidden'))

/**
 * Declarative per-state degradation copy for all three surfaces:
 * - `mcp`: agent-directed (consequence + relay action; omits `plur login`).
 * - `hook`: human-directed prompt headers (`unsupported`, `skipped_cooldown`, and
 *   `client_slow` return null so steady back-off states do not habituate the user).
 * - `doctor`: human-directed remediation (cause + fix).
 */
const REMOTE_STATUS_MESSAGES: Record<RemoteHostState, StatusMessageRenderers> = {
  ok: {
    mcp: o => o.dropped_scopes && o.dropped_scopes.length > 0
      ? `${o.host}: scope(s) ${o.dropped_scopes.join(', ')} not granted to your key — results may be missing those team engrams; tell the user to ask an admin (Admin → Service accounts).`
      : `${o.host}: ok`,
    hook: o => o.dropped_scopes && o.dropped_scopes.length > 0
      ? `[PLUR] ${o.host}: scope(s) ${o.dropped_scopes.join(', ')} not granted to your key — ask an admin (Admin → Service accounts).`
      : null,
    doctor: o => o.dropped_scopes && o.dropped_scopes.length > 0
      ? `Remote ${o.host}: scope(s) ${o.dropped_scopes.join(', ')} not granted to your key — the server silently narrowed your recall. Ask an admin (Admin → Service accounts) to grant them.`
      : null,
  },
  misconfigured: {
    mcp: o => `${o.host}: ${o.detail ?? 'its address or key has to be changed'} — team engrams unavailable; serving local only; tell the user.`,
    hook: o => `[PLUR] ${o.host}: ${o.detail ?? 'its address or key has to be changed'}.`,
    doctor: o => `Remote ${o.host}: ${o.detail ?? 'its address or key has to be changed in config.yaml'}. Queued engrams stay queued until then.`,
  },
  timeout: {
    mcp: o => `${o.host}: timed out — results may be missing team engrams; serving local only; do not retry; run plur_doctor for detail.`,
    hook: o => `[PLUR] ${o.host}: timed out — team memory skipped this prompt (serving local only).`,
    doctor: o => `Remote ${o.host}: live recall timed out — server slow or network path degraded. Check connectivity/VPN; raise PLUR_REMOTE_RECALL_TIMEOUT_MS if the host is genuinely slow.`,
  },
  unreachable: {
    mcp: o => `${o.host}: unreachable — results may be missing team engrams; serving local only; do not retry; run plur_doctor for detail.`,
    hook: o => `[PLUR] ${o.host}: unreachable — team memory skipped this prompt (serving local only).`,
    doctor: o => `Remote ${o.host}: unreachable — check connectivity/VPN/DNS. Recall serves local results only until it recovers; writes queue in the outbox.`,
  },
  auth_expired: {
    mcp: o => `${o.host}: token expired or revoked — team engrams unavailable; serving local only; tell the user to sign in at ${o.host}/auth and re-add the store via plur_stores_add.`,
    hook: o => `[PLUR] ${o.host}: token expired or revoked — sign in at ${o.host}/auth and re-add via plur_stores_add.`,
    doctor: o => `Remote ${o.host}: token expired or revoked — sign in at ${o.host}/auth and re-add the store via plur_stores_add (see the onboarding doc). Note: \`plur login\` does not work against enterprise servers.`,
  },
  forbidden: {
    mcp: o => `${o.host}: access revoked (repeated 403) — team engrams unavailable; serving local only; tell the user to ask an admin (Admin → Service accounts) or re-add via plur_stores_add.`,
    hook: o => `[PLUR] ${o.host}: access revoked — ask an admin (Admin → Service accounts), or sign in at ${o.host}/auth and re-add via plur_stores_add.`,
    doctor: o => `Remote ${o.host}: two consecutive 403s — the token's access was revoked. Ask an admin (Admin → Service accounts), or sign in at ${o.host}/auth and re-add via plur_stores_add.`,
  },
  rate_limited: {
    mcp: o => `${o.host}: rate limited — cooling down automatically; results may be missing team engrams this call; do not retry.`,
    hook: o => `[PLUR] ${o.host}: rate limited — team memory cooling down, back shortly.`,
    doctor: o => `Remote ${o.host}: server rate limit hit — the client honors Retry-After and cools down automatically. If persistent, ask the operator to raise the per-principal recall limit.`,
  },
  unsupported: {
    mcp: o => `${o.host}: server has no live-recall endpoint (older server) — serving local only; team recall resumes automatically once the server is upgraded.`,
    hook: () => null,
    doctor: o => `Remote ${o.host}: no /api/v1/recall endpoint (older server) — live team recall is parked for ${Math.round(UNSUPPORTED_TTL_MS / 60000)} minutes at a time. Upgrade the enterprise server to enable server-authoritative recall. (An old server also cannot report scope narrowing — absence of a dropped-scopes warning from this host proves nothing.)`,
  },
  skipped_cooldown: {
    mcp: o => `${o.host}: in cooldown after repeated failures — serving local only; dialing resumes automatically; run plur_doctor if this persists.`,
    hook: () => null,
    doctor: o => `Remote ${o.host}: circuit breaker open after ${BREAKER_FAILURE_THRESHOLD} consecutive failures — dialing paused ~${Math.round(BREAKER_COOLDOWN_MS / 60000)} minutes (one trial read after ~${Math.round(BREAKER_HALF_OPEN_AFTER_MS / 1000)} s), then retried automatically. Investigate reachability if this persists.`,
  },
  client_slow: {
    mcp: o => `${o.host}: this client was too busy (slow start) to read the server's answer in time — results may be missing team engrams this call; the server is not at fault; retrying is fine.`,
    hook: () => null,
    doctor: o => `Remote ${o.host}: the last live recall ran out of time while this process was blocked (cold start or a busy machine), before the server had its full budget. Not counted against the server. If it recurs, the client is starting slowly; raise PLUR_REMOTE_RECALL_TIMEOUT_MS or warm the process first.`,
  },
}

/** Agent-directed strings for MCP response surfaces. */
export function mcpRemoteWarningLine(o: RemoteStoreStatusEntry): string {
  if (isEnterpriseAuthFailure(o)) {
    return `${o.host}: credentials rejected — team engrams unavailable; tell the user to ${enterpriseRecoveryHint(o.host)}.`
  }
  return REMOTE_STATUS_MESSAGES[o.status].mcp(o)
}

/** Human-directed hook-header lines. Returns null for states that never print. */
export function hookRemoteHeaderLine(o: RemoteStoreStatusEntry): string | null {
  if (isEnterpriseAuthFailure(o)) {
    return `[PLUR] ${o.host}: credentials rejected — ${enterpriseRecoveryHint(o.host)}.`
  }
  return REMOTE_STATUS_MESSAGES[o.status].hook(o)
}

/** Human-directed plur_doctor remediation strings (cause + human fix). */
export function doctorRemoteRemediation(o: RemoteStoreStatusEntry): string | null {
  if (isEnterpriseAuthFailure(o)) {
    return `Remote ${o.host}: credentials rejected — ${enterpriseRecoveryHint(o.host)}.`
  }
  return REMOTE_STATUS_MESSAGES[o.status].doctor(o)
}

/**
 * Hook-header suppression: print on state CHANGE per host, then at most once
 * per {@link HOOK_HEADER_REPEAT_MS} per (host, state), persisted in
 * remote-health.json. `skipped_cooldown`/`unsupported` never print; recovery to
 * `ok` silently resets. Calling this CLAIMS the returned lines — callers must
 * print them. Runs under the health-file lock so concurrent hooks cannot double-print.
 */
export function claimHookDegradationLines(
  outcomes: RemoteStoreStatusEntry[],
  opts: { statePath?: string; now?: () => number; env?: NodeJS.ProcessEnv } = {},
): string[] {
  const statePath = opts.statePath ?? remoteHealthPath(opts.env ?? process.env)
  const now = (opts.now ?? Date.now)()
  const claim = (): string[] => {
    // Read INSIDE the lock — claiming against a pre-lock snapshot would
    // reintroduce the lost-update race the lock exists to close.
    const health = readRemoteHealth(statePath)
    const lines: string[] = []
    let dirty = false
    for (const o of outcomes) {
      const key = normalizeEndpointUrl(o.host)
      const h: HostHealth = health.hosts[key] ?? {}
      health.hosts[key] = h
      const line = hookRemoteHeaderLine(o)
      // The suppression key distinguishes plain-ok (never prints) from
      // ok-with-dropped-scopes (prints like a state).
      const printKey = o.status === 'ok' && o.dropped_scopes?.length ? 'dropped_scopes' : o.status
      if (line === null) {
        // Recovery / never-print state: reset the printed marker on genuine
        // recovery so the next degradation prints as a state change.
        if (o.status === 'ok' && h.printed_state && h.printed_state !== 'ok') {
          h.printed_state = 'ok'
          h.printed_at = now
          dirty = true
        }
        continue
      }
      const changed = h.printed_state !== printKey
      const stale = now - (h.printed_at ?? 0) > HOOK_HEADER_REPEAT_MS
      if (changed || stale) {
        lines.push(line)
        h.printed_state = printKey
        h.printed_at = now
        dirty = true
      }
    }
    if (dirty) writeRemoteHealth(statePath, health)
    return lines
  }
  // Fallback (lock unavailable): claim unlocked — a rare duplicate header
  // beats silently dropping a degradation warning.
  return withRemoteHealthLock(statePath, claim, claim)
}
