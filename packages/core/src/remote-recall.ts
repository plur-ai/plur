/**
 * Server-authoritative remote recall (`POST {host}/api/v1/recall`) per (url, token),
 * merged with local results. Remote rows are never cached on disk; unreachable hosts
 * degrade to local-only with explicit status. Health and breaker state persist under
 * `<root>/cache/remote-health.json` (tokens hashed).
 */

import { namespaceEngramId } from './engrams.js'
import { isFromRemoteStore } from './internal-meta.js'
import {
  BREAKER_COOLDOWN_MS, BREAKER_FAILURE_THRESHOLD, BREAKER_HALF_OPEN_AFTER_MS,
  CLIENT_SLOW_STREAK_LIMIT, HOOK_HEADER_REPEAT_MS, PROBE_CLEARABLE_STATES,
  RATE_LIMIT_DEFAULT_COOLDOWN_MS, RATE_LIMIT_MAX_COOLDOWN_MS, REMOTE_STATUS_TTL_MS,
  UNSUPPORTED_TTL_MS,
  isHostInCooldown, persistHostChanges, readRemoteHealth, recordWriteOutcome,
  remoteHealthPath, tokenHealthKey, withRemoteHealthLock, writeRemoteHealth,
  type HostHealth, type RemoteHealthFile, type RemoteHostState, type RemoteStoreStatusEntry, type TokenHealth,
} from './remote-health.js'
import { dialRemoteHost, type DialHostResult } from './remote-recall-dial.js'
import { enterpriseRecoveryHint } from './save-destination.js'
import type { Engram } from './schemas/engram.js'
import { isSharedScope } from './scope-util.js'
import { normalizeEndpointUrl } from './store/remote-store.js'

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
  let blocked = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let done = false
  let scheduled = tickMs

  const schedule = (): void => {
    if (done) return
    const serviced = (now() - started) - credit
    const remaining = Math.max(1, Math.min(tickMs, budgetMs - serviced))
    scheduled = remaining
    timer = setTimeout(tick, remaining)
    ;(timer as { unref?: () => void }).unref?.()
  }

  const tick = (): void => {
    if (done) return
    const t = now()
    const overshoot = Math.max(0, (t - last) - scheduled)
    blocked += overshoot
    credit = Math.min(maxCredit, credit + overshoot)
    last = t
    const wall = t - started
    if ((wall - credit) >= budgetMs || wall >= budgetMs + maxCredit) {
      done = true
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

/** `PLUR_REMOTE_RECALL=off|0|false` (client convention) kills the remote recall leg entirely. */
export function isRemoteRecallDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.PLUR_REMOTE_RECALL ?? '').trim().toLowerCase()
  return v === 'off' || v === '0' || v === 'false'
}

/** Resolve the effective per-call timeout: env override → caller value → default. */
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
  ids: string[]
  detail?: string
  out_of_scope?: number
}

/** Per-call summary of the remote leg; sensitive-query skips name forbidden categories only, never matched text. */
export interface RecallRemoteReport {
  state: RemoteHostState | 'not_dialed'
  hosts: RecallRemoteHostReport[]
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

/** Outcome of dialing one remote host; `detail` is bounded text chosen by PLUR, never free text from the server. */
export interface HostRecallOutcome {
  url: string
  state: RemoteHostState
  ms: number
  count: number
  ids?: string[]
  mode?: string
  vector?: boolean
  dropped_scopes?: string[]
  out_of_scope?: number
  detail?: string
}

/** One (url, token) group to dial with its filtered scopes and config-order store entries. */
export interface RemoteRecallHost {
  url: string
  token: string
  scopes: string[]
  entries: Array<{ scope: string }>
}

export interface RemoteRecallResult {
  engrams: Engram[]
  scores: Map<string, number>
  outcomes: HostRecallOutcome[]
}

export interface RemoteRecallOptions {
  timeoutMs?: number
  connectTimeoutMs?: number
  limit?: number
  statePath?: string
  now?: () => number
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
  maxStarvationCreditMs?: number
  deadlineAt?: number
}

// ---------------------------------------------------------------------------
// Org extraction & row admission
// ---------------------------------------------------------------------------

/** Lowercase org segment of a shared scope (`group:acme/eng` → `acme`), or null for personal/`public`. */
export function scopeOrg(scope: string | undefined): string | null {
  if (!scope || !isSharedScope(scope)) return null
  const colon = scope.indexOf(':')
  if (colon < 0) return null
  const org = scope.slice(colon + 1).split(/[/:]/)[0]?.trim().toLowerCase()
  return org || null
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
  out._fromRemoteStore = true
  if (Object.keys(marks).length > 0) out._serverMarks = marks
  return out as unknown as Engram
}

/** `rows` without the server rows whose id a row from this machine (in `rows` or `local`) already has. */
export function withoutShadowingRows(rows: Engram[], local: readonly Engram[] = rows): Engram[] {
  const served = new Set<string>()
  for (const e of rows) if (isFromRemoteStore(e)) served.add(e.id)
  if (served.size === 0) return rows
  const taken = new Set<string>()
  for (const e of local) if (served.has(e.id) && !isFromRemoteStore(e)) taken.add(e.id)
  return taken.size === 0 ? rows : rows.filter(e => !isFromRemoteStore(e) || !taken.has(e.id))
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

  const snapshots = new Map<string, HostHealth>()
  const dialedKeys = new Set<string>()
  const trialKeys = new Set<string>()
  const forcedKeys = new Map<string, Set<string>>()
  const force = (key: string, ...fields: string[]) => {
    const set = forcedKeys.get(key) ?? new Set<string>()
    for (const f of fields) set.add(f)
    forcedKeys.set(key, set)
  }

  const deadlineAt = opts.deadlineAt
  const inflight = new Set<AbortController>()
  let deadlineHit = false
  const dialCtx = {
    health, snapshots, dialedKeys, trialKeys, force, inflight,
    isDeadlineHit: () => deadlineHit,
    statePath, timeoutMs, connectMs, limit: opts.limit,
    truncatedQuery, today, now, fetchImpl, timerOpts,
  }

  const startedAt = now()
  let abortTimer: ReturnType<typeof setTimeout> | undefined
  let stopTimer: ReturnType<typeof setTimeout> | undefined
  let hardStop: Promise<void> | null = null
  if (deadlineAt !== undefined && Number.isFinite(deadlineAt)) {
    abortTimer = setTimeout(() => {
      deadlineHit = true
      for (const c of inflight) c.abort()
    }, Math.max(0, deadlineAt - DEADLINE_ABORT_LEAD_MS - Date.now()))
    hardStop = new Promise<void>(resolve => {
      stopTimer = setTimeout(resolve, Math.max(0, deadlineAt - Date.now()))
    })
  }
  const pending = new Set<number>()
  const runs = hosts.map((host, i): Promise<DialHostResult> => {
    const p = dialRemoteHost(host, dialCtx)
    if (!hardStop) return p
    return Promise.race([p, hardStop.then((): DialHostResult => {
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
      outcomes.push({ url: hosts[i].url, state: 'unreachable', ms: 0, count: 0, detail: 'internal_error' })
      continue
    }
    outcomes.push(s.value.outcome)
    for (const e of s.value.engrams) {
      const sc = s.value.scores.get(e.id) ?? 0
      if (seen.has(e.id)) {
        scores.set(e.id, Math.max(scores.get(e.id) ?? 0, sc))
        continue
      }
      seen.add(e.id)
      engrams.push(e)
      scores.set(e.id, sc)
    }
  }
  for (const i of pending) {
    const key = normalizeEndpointUrl(hosts[i].url)
    if (trialKeys.has(key)) delete health.hosts[key]?.half_open_trial_at
  }
  const changes: Array<{ key: string; before: HostHealth; after: HostHealth; forced?: ReadonlySet<string> }> = []
  for (const key of dialedKeys) {
    const after = JSON.parse(JSON.stringify(health.hosts[key] ?? {})) as HostHealth
    const forced = new Set(forcedKeys.get(key) ?? [])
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
 * per {@link HOOK_HEADER_REPEAT_MS} per (host, state), persisted in remote-health.json.
 */
export function claimHookDegradationLines(
  outcomes: RemoteStoreStatusEntry[],
  opts: { statePath?: string; now?: () => number; env?: NodeJS.ProcessEnv } = {},
): string[] {
  const statePath = opts.statePath ?? remoteHealthPath(opts.env ?? process.env)
  const now = (opts.now ?? Date.now)()
  // When a host recovers, its printed marker is always reset so the next degradation prints again.
  const claim = (): string[] => {
    const health = readRemoteHealth(statePath)
    const lines: string[] = []
    let dirty = false
    for (const o of outcomes) {
      const key = normalizeEndpointUrl(o.host)
      const h: HostHealth = health.hosts[key] ?? {}
      health.hosts[key] = h
      const line = hookRemoteHeaderLine(o)
      // A plain healthy answer never prints a header; a healthy answer that narrowed scopes prints once like a state.
      const printKey = o.status === 'ok' && o.dropped_scopes?.length ? 'dropped_scopes' : o.status
      if (line === null) {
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
  return withRemoteHealthLock(statePath, claim, claim)
}
