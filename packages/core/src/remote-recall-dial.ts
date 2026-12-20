/**
 * Per-host dialing, breaker state transitions, response envelope validation,
 * and row post-processing extracted from `remote-recall.ts`.
 */
import { z } from 'zod'
import { namespaceEngramId } from './engrams.js'
import { asHydrated } from './internal-meta.js'
import { logger } from './logger.js'
import {
  BREAKER_COOLDOWN_MS,
  BREAKER_FAILURE_THRESHOLD,
  BREAKER_HALF_OPEN_AFTER_MS,
  CLIENT_SLOW_STREAK_LIMIT,
  RATE_LIMIT_DEFAULT_COOLDOWN_MS,
  RATE_LIMIT_MAX_COOLDOWN_MS,
  UNSUPPORTED_TTL_MS,
  claimHalfOpenTrial,
  cooldownOpenedAt,
  isLegacyRateLimitCooldown,
  tokenHealthKey,
  type HostHealth,
  type RemoteHealthFile,
  type RemoteHostState,
  type TokenHealth,
} from './remote-health.js'
import type { HostRecallOutcome, RemoteRecallHost } from './remote-recall.js'
import type { Engram } from './schemas/engram.js'
import { isScopeWithin } from './scope-util.js'
import { authenticatedFetch, RemoteConfigurationError, RemoteRequestError } from './store/authenticated-fetch.js'
import {
  nestValidity,
  normalizeEndpointUrl,
  outOfScopeMessage,
  readBodyCapped,
  safeOrigin,
  salvageRemoteRow,
} from './store/remote-store.js'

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

export interface DialHostResult {
  outcome: HostRecallOutcome
  engrams: Engram[]
  scores: Map<string, number>
}

/** Hard cap on a remote response body (prevents OOM/stall from huge JSON). */
export const MAX_REMOTE_RESPONSE_BYTES = 128 * 1024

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

export interface DialHostContext {
  health: RemoteHealthFile
  snapshots: Map<string, HostHealth>
  dialedKeys: Set<string>
  trialKeys: Set<string>
  force: (key: string, ...fields: string[]) => void
  inflight: Set<AbortController>
  isDeadlineHit: () => boolean
  statePath: string
  timeoutMs: number
  connectMs: number
  limit: number | undefined
  truncatedQuery: string
  today: string
  now: () => number
  fetchImpl: typeof fetch
  timerOpts: { maxCreditMs?: number }
  triggerHeaders: Record<string, string>
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n))
}

function parseRetryAfterMs(header: string | null, now: number): number | null {
  if (!header) return null
  const secs = parseInt(header, 10)
  if (Number.isFinite(secs) && String(secs) === header.trim()) return Math.max(0, secs * 1000)
  const date = Date.parse(header)
  if (Number.isFinite(date)) return Math.max(0, date - now)
  return null
}

/** Validate, scope-guard, namespace, and score one host's rows; a row without tags never makes scoring throw. */
export function processHostRows(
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
    const candidate = (r.data && typeof r.data === 'object' && !('statement' in r))
      ? { ...(r.data as Record<string, unknown>), id: r.id, scope: r.scope, status: r.status }
      : r
    const salvaged = salvageRemoteRow(candidate, { url: host.url, rowId: candidate.id })
    if (!salvaged) {
      const safeId = String(candidate.id ?? '').replace(/[^\w:./-]/g, '?').slice(0, 64)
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
    const cloned = asHydrated(admitServerRow(e, entry.scope))
    if (!Array.isArray(cloned.tags)) cloned.tags = []
    const act = (cloned.activation && typeof cloned.activation === 'object') ? cloned.activation : {} as Partial<Engram['activation']>
    cloned.activation = {
      ...act,
      storage_strength: typeof act.storage_strength === 'number' ? act.storage_strength : 1.0,
      frequency: typeof act.frequency === 'number' ? act.frequency : 0,
      retrieval_strength: typeof act.retrieval_strength === 'number' ? act.retrieval_strength : 0.7,
      last_accessed: today,
    }
    const rawScore = r.score
    const serverScore = typeof rawScore === 'number' && Number.isFinite(rawScore) ? clamp01(rawScore) : undefined
    delete cloned.score
    accepted.push({ engram: cloned, serverScore })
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

interface HostHealthOps {
  finish: (state: RemoteHostState, extra?: Partial<HostRecallOutcome>, rows?: { engrams: Engram[]; scores: Map<string, number> }) => DialHostResult
  networkFailure: (state: 'timeout' | 'unreachable', detail?: string) => DialHostResult
  closeBreakerIfTrial: () => void
  isTrial: () => boolean
  setTrial: (v: boolean) => void
}

function createHostHealthOps(
  host: RemoteRecallHost,
  key: string,
  h: HostHealth,
  th: TokenHealth,
  t0: number,
  ctx: DialHostContext,
): HostHealthOps {
  let trial = false
  const finish = (
    state: RemoteHostState,
    extra: Partial<HostRecallOutcome> = {},
    rows: { engrams: Engram[]; scores: Map<string, number> } = { engrams: [], scores: new Map() },
  ): DialHostResult => {
    h.last_state = state
    h.updated_at = ctx.now()
    return {
      outcome: { url: host.url, state, ms: ctx.now() - t0, count: rows.engrams.length, ids: rows.engrams.map(e => e.id), ...extra },
      engrams: rows.engrams,
      scores: rows.scores,
    }
  }
  const openBreaker = (): void => {
    h.cooldown_until = ctx.now() + BREAKER_COOLDOWN_MS
    h.cooldown_opened_at = ctx.now()
    delete h.half_open_trial_at
    h.failures = 0
  }
  const closeBreakerIfTrial = (): void => {
    if (!trial) return
    h.cooldown_until = 0
    delete h.cooldown_opened_at
    delete h.half_open_trial_at
    ctx.force(key, 'cooldown_until', 'cooldown_opened_at', 'half_open_trial_at')
  }
  const networkFailure = (state: 'timeout' | 'unreachable', detail?: string): DialHostResult => {
    h.failures = (h.failures ?? 0) + 1
    th.forbidden_count = 0
    if (trial || h.failures >= BREAKER_FAILURE_THRESHOLD) openBreaker()
    return finish(state, detail ? { detail } : {})
  }
  return { finish, networkFailure, closeBreakerIfTrial, isTrial: () => trial, setTrial: v => { trial = v } }
}

function checkPreDialSkip(
  key: string,
  h: HostHealth,
  th: TokenHealth,
  t0: number,
  ctx: DialHostContext,
  ops: HostHealthOps,
): DialHostResult | null {
  if ((th.rate_limited_until ?? 0) > t0) return ops.finish('skipped_cooldown')
  if ((h.cooldown_until ?? 0) > t0) {
    if (isLegacyRateLimitCooldown(h)) return ops.finish('skipped_cooldown')
    if ((h.unsupported_until ?? 0) > t0) return ops.finish('skipped_cooldown')
    const openedAt = cooldownOpenedAt(h)
    const due = t0 - openedAt >= BREAKER_HALF_OPEN_AFTER_MS && (h.half_open_trial_at ?? -Infinity) < openedAt
    if (!due) return ops.finish('skipped_cooldown')
    const claim = claimHalfOpenTrial(ctx.statePath, key, t0)
    if (claim.result === 'denied') return ops.finish('skipped_cooldown')
    const snap = ctx.snapshots.get(key)!
    if (claim.result === 'free') {
      for (const f of ['cooldown_until', 'cooldown_opened_at', 'half_open_trial_at', 'failures'] as const) {
        const v = claim.current?.[f]
        if (v === undefined) { delete h[f]; delete snap[f] } else { h[f] = v; snap[f] = v }
      }
    } else {
      ops.setTrial(true)
      ctx.trialKeys.add(key)
      h.half_open_trial_at = t0
      snap.half_open_trial_at = t0
    }
  }
  if ((h.unsupported_until ?? 0) > t0) return ops.finish('unsupported', { detail: 'unsupported_ttl' })
  return null
}

async function handleHostResponse(
  res: Response,
  host: RemoteRecallHost,
  key: string,
  h: HostHealth,
  th: TokenHealth,
  ctx: DialHostContext,
  ops: HostHealthOps,
): Promise<DialHostResult> {
  h.client_slow_streak = 0
  ctx.force(key, 'client_slow_streak')
  if (res.status < 500) ops.closeBreakerIfTrial()

  if (res.status === 401) { h.failures = 0; th.forbidden_count = 0; return ops.finish('auth_expired') }
  if (res.status === 403) {
    h.failures = 0
    th.forbidden_count = (th.forbidden_count ?? 0) + 1
    return th.forbidden_count >= 2 ? ops.finish('forbidden') : ops.finish('unreachable', { detail: 'http_403_unconfirmed' })
  }
  if (res.status === 404) {
    h.failures = 0
    th.forbidden_count = 0
    h.unsupported_until = ctx.now() + UNSUPPORTED_TTL_MS
    return ops.finish('unsupported', { detail: 'http_404' })
  }
  if (res.status === 422) { th.forbidden_count = 0; return ops.finish('unreachable', { detail: 'http_422_refused' }) }
  if (res.status === 429) {
    h.failures = 0
    th.forbidden_count = 0
    const retryMs = parseRetryAfterMs(res.headers.get('retry-after'), ctx.now())
    th.rate_limited_until = ctx.now() + Math.min(retryMs ?? RATE_LIMIT_DEFAULT_COOLDOWN_MS, RATE_LIMIT_MAX_COOLDOWN_MS)
    return ops.finish('rate_limited')
  }
  if (!res.ok) return ops.networkFailure('unreachable', `http_${res.status}`)

  const text = await readBodyCapped(res, MAX_REMOTE_RESPONSE_BYTES)
  if (text === null) return ops.networkFailure('unreachable', 'oversize')
  let parsedBody: unknown
  try { parsedBody = JSON.parse(text) } catch { return ops.networkFailure('unreachable', 'bad_json') }
  if (Array.isArray(parsedBody)) parsedBody = { results: parsedBody }
  const envelope = RecallEnvelopeSchema.safeParse(parsedBody)
  if (!envelope.success) return ops.networkFailure('unreachable', 'bad_envelope')

  h.failures = 0
  th.forbidden_count = 0
  h.cooldown_until = 0
  delete h.cooldown_opened_at
  delete h.half_open_trial_at
  ctx.force(key, 'failures', 'cooldown_until', 'cooldown_opened_at', 'half_open_trial_at')
  const rows = processHostRows(envelope.data.results, host, ctx.today)
  const dropped = envelope.data.dropped_scopes
  return ops.finish('ok', {
    ...(envelope.data.mode ? { mode: envelope.data.mode } : {}),
    ...(typeof envelope.data.vector === 'boolean' ? { vector: envelope.data.vector } : {}),
    ...(dropped && dropped.length > 0 ? { dropped_scopes: dropped } : {}),
    ...(rows.outOfScope > 0 ? { out_of_scope: rows.outOfScope } : {}),
  }, rows)
}

function handleDialException(
  err: unknown,
  h: HostHealth,
  expiry: BudgetExpiry | undefined,
  ctx: DialHostContext,
  ops: HostHealthOps,
): DialHostResult {
  if (err instanceof RemoteConfigurationError || err instanceof RemoteRequestError) {
    if (ops.isTrial()) delete h.half_open_trial_at
    return ops.finish('misconfigured', { detail: err.message })
  }
  const isAbort = err instanceof Error && err.name === 'AbortError'
  if (isAbort && !expiry && ctx.isDeadlineHit()) {
    if (ops.isTrial()) delete h.half_open_trial_at
    return ops.finish('timeout', { detail: 'recall_deadline' })
  }
  if (isAbort && expiry?.clientSlow) {
    h.client_slow_streak = (h.client_slow_streak ?? 0) + 1
    if (h.client_slow_streak > CLIENT_SLOW_STREAK_LIMIT) return ops.networkFailure('timeout', 'client_slow_streak')
    if (ops.isTrial()) delete h.half_open_trial_at
    return ops.finish('client_slow', { detail: 'event_loop_blocked' })
  }
  h.client_slow_streak = 0
  return ops.networkFailure(
    isAbort ? 'timeout' : 'unreachable',
    isAbort ? undefined : (err instanceof Error ? err.message.slice(0, 120) : undefined),
  )
}

/**
 * Dial a single remote recall host under connect/overall timers and breaker state.
 * A single 403 is never read as a revoked token; it takes two in a row.
 */
export async function dialRemoteHost(host: RemoteRecallHost, ctx: DialHostContext): Promise<DialHostResult> {
  const key = normalizeEndpointUrl(host.url)
  const h: HostHealth = ctx.health.hosts[key] ?? {}
  ctx.health.hosts[key] = h
  if (!ctx.snapshots.has(key)) ctx.snapshots.set(key, JSON.parse(JSON.stringify(h)) as HostHealth)
  delete h.forbidden_count
  const tokens = h.tokens ?? (h.tokens = {})
  const tk = tokenHealthKey(host.token)
  const th: TokenHealth = tokens[tk] ?? (tokens[tk] = {})
  const t0 = ctx.now()
  const ops = createHostHealthOps(host, key, h, th, t0, ctx)

  const skipped = checkPreDialSkip(key, h, th, t0, ctx, ops)
  if (skipped) return skipped

  const ctrl = new AbortController()
  ctx.dialedKeys.add(key)
  ctx.inflight.add(ctrl)
  if (ctx.isDeadlineHit()) ctrl.abort()
  let expiry: BudgetExpiry | undefined
  const abortFor = (info: BudgetExpiry) => { expiry ??= info; ctrl.abort() }
  // Budget timer accounts for event-loop starvation so local blocking never blames the server.
  const cancelOverall = startBudgetTimer(ctx.timeoutMs, abortFor, ctx.timerOpts)
  let cancelConnect: (() => void) | undefined = startBudgetTimer(Math.min(ctx.connectMs, ctx.timeoutMs), abortFor, ctx.timerOpts)
  try {
    const res = await authenticatedFetch(`${key}/api/v1/recall`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        Authorization: `Bearer ${host.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        // What triggered the read and which client sent it (#1973): no
        // query, folder or user detail.
        ...ctx.triggerHeaders,
      },
      body: JSON.stringify({
        query: ctx.truncatedQuery,
        mode: 'hybrid',
        ...(ctx.limit != null ? { limit: Math.min(100, Math.max(1, Math.floor(ctx.limit))) } : {}),
        ...(host.scopes.length > 0 ? { scopes: host.scopes } : {}),
        timeout_ms: ctx.timeoutMs,
      }),
    }, ctx.fetchImpl)
    cancelConnect?.()
    cancelConnect = undefined
    return await handleHostResponse(res, host, key, h, th, ctx, ops)
  } catch (err) {
    return handleDialException(err, h, expiry, ctx, ops)
  } finally {
    ctx.inflight.delete(ctrl)
    cancelConnect?.()
    cancelOverall()
  }
}
