/**
 * Server-authoritative remote recall (`POST {host}/api/v1/recall`) per (url, token),
 * merged with local results. Remote rows are never cached on disk; unreachable hosts
 * degrade to local-only with explicit status. Health and breaker state persist under
 * `<root>/cache/remote-health.json` (tokens hashed).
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

/** Hard cap on query text sent to a remote host (limits privacy bleed). */
export const MAX_REMOTE_QUERY_CHARS = 1000

/** Hard cap on a remote response body (prevents OOM/stall from huge JSON). */
export const MAX_REMOTE_RESPONSE_BYTES = 128 * 1024

/** Default per-call remote timeout (`PLUR_REMOTE_RECALL_TIMEOUT_MS` overrides). */
export const DEFAULT_REMOTE_RECALL_TIMEOUT_MS = 2000

/** Warm-up timeout for first remote call in a process (`PLUR_REMOTE_RECALL_TIMEOUT_MS` overrides). */
export const WARM_REMOTE_RECALL_TIMEOUT_MS = 5000

/** End-to-end recall deadline covering local pipeline, remote leg, and bookkeeping (`PLUR_RECALL_DEADLINE_MS` overrides). */
export const DEFAULT_RECALL_DEADLINE_MS = 10_000

/** Max lock wait for freshness bookkeeping; reads must not queue behind writers. */
export const RECALL_BOOKKEEPING_LOCK_WAIT_MS = 500

/** Lead time before deadline to abort in-flight remote requests so outcomes record cleanly. */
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

/** Event-loop sampling interval for {@link startBudgetTimer}. */
export const BUDGET_TICK_MS = 50

/** Cap on wall time credited for event-loop starvation (credit is only ever earned while blocked). */
export const MAX_STARVATION_CREDIT_MS = 5000

/** Why a {@link startBudgetTimer} fired. */
export interface BudgetExpiry {
  /** Extra wall time credited back because this process's loop was blocked. */
  creditMs: number
  /** Wall time since the timer started. */
  wallMs: number
  /** True when local event-loop blocking exhausted the wall cap before full service (`client_slow`, never counted against the breaker). */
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
  /** Namespaced IDs returned by this host before cross-host dedup. */
  ids: string[]
  detail?: string
  /** Rows it sent from a scope it was not asked for; they were dropped. */
  out_of_scope?: number
}

/** Per-call summary of the remote leg (`ok`, first non-ok host state, or `not_dialed`). */
export interface RecallRemoteReport {
  state: RemoteHostState | 'not_dialed'
  hosts: RecallRemoteHostReport[]
  /** Set when sensitive-query filtering skipped dialing (categories only, never matched text). */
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

/** One (url, token) group to dial with its filtered scopes and config-order store entries. */
export interface RemoteRecallHost {
  url: string
  token: string
  /** Scopes to request from this host — the dialed relevant subset. */
  scopes: string[]
  /** Dialed store entries in config order (rows map to the first matching entry; `global` maps to the first). */
  entries: Array<{ scope: string }>
}

export interface RemoteRecallResult {
  /** Validated, scope-guarded, namespaced rows across all hosts (first host wins on ID collision; scores max-merged). */
  engrams: Engram[]
  /** Per-namespaced-id relevance in [0, 1] (server score or rank-mapped fallback). */
  scores: Map<string, number>
  outcomes: HostRecallOutcome[]
}

export interface RemoteRecallOptions {
  /** Total per-host budget (headers + body). */
  timeoutMs?: number
  /** Connect-phase budget (default 2/3 of `timeoutMs`). */
  connectTimeoutMs?: number
  limit?: number
  /** Health-state file path (default `<PLUR_PATH|~/.plur>/cache/remote-health.json`). */
  statePath?: string
  now?: () => number
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
  /** Starvation-credit ceiling for budget timers (test seam; default {@link MAX_STARVATION_CREDIT_MS}). */
  maxStarvationCreditMs?: number
  /** End-to-end recall deadline (epoch ms); aborts in-flight requests without tripping the breaker. */
  deadlineAt?: number
}

// ---------------------------------------------------------------------------
// Org extraction for the dialing rule
// ---------------------------------------------------------------------------

/** Lowercase org segment of a shared scope (`group:acme/eng` → `acme`), or null for personal/`public`. */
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

/** Tolerant recall envelope (unknown fields pass through; bare arrays coerce to `{ results }`). */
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
 * Stamp a store row without mutating input: drop any row-supplied `_`-prefixed keys
 * (loader markers are never the row's), narrow `global` to `storeScope`, and namespace ID.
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
 * Admit a remote server row into local reads: stamp it, demote server pins/locks into
 * `_serverMarks`, namespace relation links to `storeScope`, and mark `_fromRemoteStore`.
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

/** Validate, scope-guard, namespace, and score one host's rows (normalized activation, fresh `last_accessed`). */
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
    // Tolerate DB-row shape `{ id, scope, status, data }` (authoritative columns win over `data`).
    const candidate = (r.data && typeof r.data === 'object' && !('statement' in r))
      ? { ...(r.data as Record<string, unknown>), id: r.id, scope: r.scope, status: r.status }
      : r
    const salvaged = salvageRemoteRow(candidate as Record<string, unknown>, { url: host.url, rowId: (candidate as Record<string, unknown>).id })
    if (!salvaged) {
      const safeId = String((candidate as Record<string, unknown>).id ?? '').replace(/[^\w:./-]/g, '?').slice(0, 64)
      logger.debug(`[plur:remote-recall] ${safeOrigin(host.url)} returned a malformed row (id="${safeId}") — dropped`)
      continue
    }
    nestValidity(salvaged.data, r.created_at)
    const e = salvaged.data as unknown as Engram
    const entry = e.scope === 'global'
      ? dialedEntries[0]
      : dialedEntries.find(en => isScopeWithin(e.scope, en.scope))
    if (!entry) {
      logger.debug(`[plur:remote-recall] ${safeOrigin(host.url)} row ${e.id} outside dialed scopes (${e.scope}) — dropped`)
      outOfScope++
      continue
    }
    const cloned = admitServerRow(e, entry.scope) as any
    // Ensure `tags` is an array so scoring must not throw on a row without tags.
    if (!Array.isArray(cloned.tags)) cloned.tags = []
    // Spread `...act` first so type-guarded defaults win over malformed server values.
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
    delete cloned.score
    accepted.push({ engram: cloned as Engram, serverScore })
  }

  const n = accepted.length
  const scores = new Map<string, number>()
  const engrams: Engram[] = []
  for (let i = 0; i < n; i++) {
    const { engram, serverScore } = accepted[i]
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
 * Dial hosts in parallel under per-host and overall deadline budgets, returning validated
 * rows and outcomes. Never throws or exceeds budget; merges changed health fields under lock.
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
        // Require 2 consecutive 403s before marking forbidden (scope narrowing is never 403).
        if (th.forbidden_count >= 2) return finish('forbidden')
        return finish('unreachable', { detail: 'http_403_unconfirmed' })
      }
      if (res.status === 404) {
        h.failures = 0
        th.forbidden_count = 0
        h.unsupported_until = now() + UNSUPPORTED_TTL_MS
        return finish('unsupported', { detail: 'http_404' })
      }
      if (res.status === 422) {
        // Request refusal neither counts toward nor resets the host breaker.
        th.forbidden_count = 0
        return finish('unreachable', { detail: 'http_422_refused' })
      }
      if (res.status === 429) {
        h.failures = 0
        th.forbidden_count = 0
        const retryMs = parseRetryAfterMs(res.headers.get('retry-after'), now())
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
        if (trial) delete h.half_open_trial_at
        return finish('timeout', { detail: 'recall_deadline' })
      }
      if (isAbort && expiry?.clientSlow) {
        // Local loop starvation does not trip the breaker until past CLIENT_SLOW_STREAK_LIMIT.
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
