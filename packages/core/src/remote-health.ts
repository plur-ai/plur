/**
 * Persistent per-host and per-credential remote health state (`remote-health.json`):
 * file lock, field-level merge, circuit breaker cooldown, half-open trial claim,
 * and write-leg outcome accounting.
 */

import * as fs from 'fs'
import { createHash } from 'crypto'
import { dirname, join } from 'path'
import { atomicWrite } from './atomic-write.js'
import { withLock } from './file-lock.js'
import { plurRoot } from './plur-home.js'
import { makeStoreDir } from './store-access.js'
import { normalizeEndpointUrl } from './store/remote-store.js'

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Consecutive network-class failures (timeout/unreachable/5xx/bad body)
 *  before the circuit breaker opens for {@link BREAKER_COOLDOWN_MS}. */
export const BREAKER_FAILURE_THRESHOLD = 3
export const BREAKER_COOLDOWN_MS = 5 * 60 * 1000

/**
 * How long an open breaker waits before it lets ONE trial read through, so a
 * host that recovers soon after the breaker opens is not parked for the full
 * {@link BREAKER_COOLDOWN_MS}. One trial per cooldown, claimed
 * under the health-file lock so concurrent processes do not all dial at once. A
 * success closes the breaker; a network failure re-opens it for a full cooldown.
 */
export const BREAKER_HALF_OPEN_AFTER_MS = 60 * 1000

/**
 * How many `client_slow` results in a row a host is given before further ones
 * count as host timeouts. A `client_slow` result is not the
 * host's fault on its own; but a process whose loop is blocked on EVERY call
 * would otherwise never open the breaker against a server that is really
 * dead, and would pay the full hard cap on each call. After this many in a
 * row the host has had its chances: the next one is evidence about it too.
 * Any answer from the host resets the run.
 */
export const CLIENT_SLOW_STREAK_LIMIT = 3

/** How long a 404 parks a host on `unsupported` — bounded, NOT process
 *  lifetime: a long-lived MCP server must not park a healthy host on the
 *  legacy path after one LB hiccup until restart. */
export const UNSUPPORTED_TTL_MS = 10 * 60 * 1000

/** 429 cooldown when the server sends no usable Retry-After. */
export const RATE_LIMIT_DEFAULT_COOLDOWN_MS = 30 * 1000
/** Upper bound on an honored Retry-After — a hostile/buggy header must not
 *  park a host for a day. */
export const RATE_LIMIT_MAX_COOLDOWN_MS = 60 * 60 * 1000

/** Hook-header suppression window: after printing (host, state), the same
 *  pair prints again at most once per this window (default 4h). */
export const HOOK_HEADER_REPEAT_MS = 4 * 60 * 60 * 1000

/**
 * How long a recorded per-host outcome may still be shown as CURRENT. A recall
 * that dials nothing leaves the old entry in place, so without this an early
 * failure would be reported for the life of the process. Aligned with
 * {@link BREAKER_COOLDOWN_MS}.
 */
export const REMOTE_STATUS_TTL_MS = BREAKER_COOLDOWN_MS

/**
 * States a successful non-recall interaction (e.g. the `/me` probe) genuinely
 * contradicts and may therefore clear: network-class only. `unsupported`,
 * `rate_limited` and authorization states must not be masked by a probe on a
 * different route — a silent failure is worse than a false alarm.
 */
export const PROBE_CLEARABLE_STATES: ReadonlySet<RemoteHostState> =
  new Set<RemoteHostState>(['timeout', 'unreachable', 'skipped_cooldown', 'client_slow'])

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RemoteHostState =
  | 'ok'
  | 'timeout'
  | 'unreachable'
  | 'auth_expired'
  | 'forbidden'
  | 'rate_limited'
  | 'unsupported'
  | 'skipped_cooldown'
  /** The request timed out because THIS process's event loop was
   *  blocked (cold start, busy machine) — not counted against the host. */
  | 'client_slow'
  /** The store's address or key has to be changed here (plain http, a
   *  redirect): `detail` says what. Not counted against the host. */
  | 'misconfigured'

export interface RemoteStoreStatusEntry {
  host: string
  enterprise?: boolean
  status: RemoteHostState
  /** What to change, for `misconfigured`. */
  detail?: string
  dropped_scopes?: string[]
  ms?: number
  count?: number
  /** When this outcome was observed (epoch ms). */
  observed_at?: number
  /** Age of the observation at the time the status was read (ms).
   *  Renderers MUST NOT present a non-zero age as the host's state "now". */
  age_ms?: number
}

/**
 * Per-CREDENTIAL state. Recall dials per
 * (url, token), and two tokens on one url are two credentials with
 * independent validity and — the server limits per principal — independent
 * rate budgets. Keyed by {@link tokenHealthKey}, never by the token itself.
 */
export interface TokenHealth {
  /** Consecutive 403s for THIS token — 2 required before `forbidden`. */
  forbidden_count?: number
  /** 429 Retry-After cooldown for THIS token (epoch ms). */
  rate_limited_until?: number
}

export interface HostHealth {
  /** Consecutive network-class failures (timeout/unreachable/5xx/bad body).
   *  Reachability is a fact about the HOST, shared by every token. */
  failures?: number
  /** Breaker open until (epoch ms) — `skipped_cooldown` while in force, for
   *  every token. Set by the network breaker only; a 429 cools down the token
   *  that earned it (`tokens[k].rate_limited_until`). An older file may still
   *  carry a 429 cooldown here; it is honored until it expires. */
  cooldown_until?: number
  /** When the breaker cooldown opened (epoch ms), for the trial read. When
   *  absent it is derived as `cooldown_until − cooldown`. */
  cooldown_opened_at?: number
  /** When this cooldown's one trial read was claimed (epoch ms). */
  half_open_trial_at?: number
  /** 404 TTL — `unsupported` while in force. */
  unsupported_until?: number
  /** Consecutive `client_slow` results; reset by any answer. */
  client_slow_streak?: number
  /** Legacy host-wide 403 streak, from before the per-token split. Ignored
   *  and dropped on the next dial: a streak built from several tokens'
   *  403s is not evidence that any one of them was revoked. */
  forbidden_count?: number
  /** Per-credential state, keyed by {@link tokenHealthKey}. */
  tokens?: Record<string, TokenHealth>
  last_state?: RemoteHostState
  updated_at?: number
  /** Hook-header suppression bookkeeping. */
  printed_state?: string
  printed_at?: number
}

export interface RemoteHealthFile {
  version: 1
  hosts: Record<string, HostHealth>
}

// ---------------------------------------------------------------------------
// File persistence & lock
// ---------------------------------------------------------------------------

/**
 * The key a token's state is persisted under in remote-health.json: a
 * truncated SHA-256, so the file never holds a credential. 64 bits is ample to
 * keep a handful of tokens per host apart; a collision would only merge two
 * tokens' advisory state.
 */
export function tokenHealthKey(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 16)
}

/** Default health-file path. Honors PLUR_PATH like the rest of the CLI. */
export function remoteHealthPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(plurRoot(undefined, env), 'cache', 'remote-health.json')
}

export function readRemoteHealth(path: string): RemoteHealthFile {
  try {
    const raw = JSON.parse(fs.readFileSync(path, 'utf8'))
    if (raw && typeof raw === 'object' && raw.version === 1 && raw.hosts && typeof raw.hosts === 'object') {
      return raw as RemoteHealthFile
    }
  } catch { /* missing or corrupt → fresh state */ }
  return { version: 1, hosts: {} }
}

/**
 * Atomic write: two concurrent one-shot hook processes must never
 * interleave partial writes.
 * Atomicity alone is not enough against LOST UPDATES — callers that mutate
 * state they read earlier must go through {@link persistHostChanges} or
 * {@link withRemoteHealthLock}, which re-read under the file lock.
 */
export function writeRemoteHealth(path: string, file: RemoteHealthFile): boolean {
  try {
    atomicWrite(path, JSON.stringify(file), { durable: false })
    return true
  } catch {
    // health persistence is best-effort — never break recall
    return false
  }
}

/** Lock options for remote-health.json — the critical section is a
 *  read+merge+rename of a small JSON file (milliseconds), and withLock's
 *  retry delay is a synchronous busy-wait, so keep the worst-case wait small
 *  (25+50+100 = 175 ms) rather than the 3.1 s engrams.yaml default. */
const HEALTH_LOCK_OPTS = { maxRetries: 3, baseDelay: 25 }

/**
 * Run `fn` holding the remote-health.json file lock (the same
 * `withLock` used for engrams.yaml/config.yaml persistence). Health state is
 * ADVISORY — if the lock cannot be acquired, `fallback` runs unlocked rather
 * than failing recall or dropping a degradation header.
 */
export function withRemoteHealthLock<T>(statePath: string, fn: () => T, fallback: () => T): T {
  try {
    makeStoreDir(dirname(statePath))
    return withLock(statePath, fn, HEALTH_LOCK_OPTS)
  } catch {
    return fallback()
  }
}

// ---------------------------------------------------------------------------
// Field-level merge & half-open trial state machine
// ---------------------------------------------------------------------------

/** Counters: a change is applied as a delta against the current file, so two
 *  processes' increments add up; a reset to 0 is applied as 0. */
const COUNTER_FIELDS: ReadonlySet<string> = new Set(['failures', 'client_slow_streak', 'forbidden_count'])
/** Never written by a recall — owned by hook degradation line claiming. */
const PRINT_FIELDS: ReadonlySet<string> = new Set(['printed_state', 'printed_at'])

/** Apply the field changes `before → after` onto `target` (in place). */
function applyFieldChanges(
  target: Record<string, unknown>,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  skip: ReadonlySet<string>,
  /** Fields this call observed and must write even when its own value did not
   *  change: the host answered, so `failures`, the
   *  cooldown and `last_state` are what it saw — whatever another process
   *  wrote meanwhile. */
  forced: ReadonlySet<string> = new Set(),
): boolean {
  let changed = false
  for (const k of new Set([...Object.keys(before), ...Object.keys(after), ...forced])) {
    if (skip.has(k)) continue
    const b = before[k]
    const a = after[k]
    if (forced.has(k)) {
      if (target[k] === a) continue
      changed = true
      if (a === undefined) delete target[k]; else target[k] = a
      continue
    }
    if (b === a) continue
    changed = true
    if (a === undefined) { delete target[k]; continue }
    if (COUNTER_FIELDS.has(k) && typeof a === 'number' && a !== 0) {
      const base = typeof target[k] === 'number' ? target[k] as number : 0
      target[k] = Math.max(0, base + a - (typeof b === 'number' ? b : 0))
      continue
    }
    target[k] = a
  }
  return changed
}

/**
 * Persist only the fields this call CHANGED about each host, against the
 * current file under the lock; counters apply as deltas. Writing whole entries
 * would erase concurrent updates (trial claims, cooldown clears, another
 * token's 429). Never write `printed_state`/`printed_at`: a recall does not own
 * them, and clobbering a claim double-prints.
 */
export function persistHostChanges(
  statePath: string,
  changes: Array<{ key: string; before: HostHealth; after: HostHealth; forced?: ReadonlySet<string> }>,
): void {
  if (changes.length === 0) return
  const readApplyWrite = (): void => {
    const current = readRemoteHealth(statePath)
    let dirty = false
    for (const { key, before, after, forced } of changes) {
      const cur: HostHealth = { ...(current.hosts[key] ?? {}) }
      // A success this call saw is older than what the file now says about the host (another process recorded failures or
      // opened the breaker after it — e.g. while a slower host of this same
      // call was still pending). The newer record wins: this call's host-level
      // fields are not written; per-token state still is.
      const staleSuccess = after.last_state === 'ok'
        && typeof cur.updated_at === 'number' && typeof after.updated_at === 'number'
        && cur.updated_at > after.updated_at
      let changed = staleSuccess ? false : applyFieldChanges(
        cur as Record<string, unknown>, before as Record<string, unknown>, after as Record<string, unknown>,
        new Set([...PRINT_FIELDS, 'tokens']), forced,
      )
      // The record's time never moves backwards.
      if (changed && typeof current.hosts[key]?.updated_at === 'number' && typeof cur.updated_at === 'number'
        && cur.updated_at < current.hosts[key].updated_at!) {
        cur.updated_at = current.hosts[key].updated_at
      }
      const bt = before.tokens ?? {}
      const at = after.tokens ?? {}
      for (const tk of new Set([...Object.keys(bt), ...Object.keys(at)])) {
        const target: TokenHealth = { ...(cur.tokens?.[tk] ?? {}) }
        if (applyFieldChanges(target as Record<string, unknown>, (bt[tk] ?? {}) as Record<string, unknown>,
          (at[tk] ?? {}) as Record<string, unknown>, new Set())) {
          cur.tokens = { ...(cur.tokens ?? {}), [tk]: target }
          changed = true
        }
      }
      if (changed) { current.hosts[key] = cur; dirty = true }
    }
    if (dirty) writeRemoteHealth(statePath, current)
  }
  // Unlocked fallback is the same field-level read-apply-write — still far
  // narrower than a whole-entry overwrite when the lock is unavailable.
  withRemoteHealthLock(statePath, readApplyWrite, readApplyWrite)
}

/**
 * Is the host-wide cooldown an older file's 429 rather than the network breaker?
 * The breaker always records `cooldown_opened_at`; an older file's 429 never did.
 * `last_state` alone cannot tell them apart: another token's 429 answered after
 * the breaker opened also leaves `rate_limited` there.
 */
export function isLegacyRateLimitCooldown(h: HostHealth): boolean {
  return h.last_state === 'rate_limited' && h.cooldown_opened_at === undefined
}

/** When the current breaker cooldown opened. */
export function cooldownOpenedAt(h: HostHealth): number {
  return h.cooldown_opened_at ?? ((h.cooldown_until ?? 0) - BREAKER_COOLDOWN_MS)
}

/**
 * Claim this cooldown's single trial read under the health-file lock
 * (re-reading inside it), so only one process dials.
 * - `trial`: claimed; dial it.
 * - `free`: cooldown already ended — dial normally; `current` resyncs the snapshot.
 * - `denied`: not due, already claimed, or the lock/persist failed (fails closed).
 */
export function claimHalfOpenTrial(
  statePath: string, key: string, now: number,
): { result: 'trial' | 'free' | 'denied'; current?: HostHealth } {
  const claim = (): { result: 'trial' | 'free' | 'denied'; current?: HostHealth } => {
    const cur = readRemoteHealth(statePath)
    const ch: HostHealth = cur.hosts[key] ?? {}
    if (!((ch.cooldown_until ?? 0) > now)) return { result: 'free', current: { ...ch } }
    // A legacy host-wide 429 is honoured to its end (see remoteRecall).
    if (isLegacyRateLimitCooldown(ch)) return { result: 'denied' }
    const openedAt = cooldownOpenedAt(ch)
    if (now - openedAt < BREAKER_HALF_OPEN_AFTER_MS) return { result: 'denied' }
    if ((ch.half_open_trial_at ?? -Infinity) >= openedAt) return { result: 'denied' }
    ch.half_open_trial_at = now
    cur.hosts[key] = ch
    return writeRemoteHealth(statePath, cur) ? { result: 'trial' } : { result: 'denied' }
  }
  return withRemoteHealthLock(statePath, claim, () => ({ result: 'denied' }))
}

/**
 * Is this host's breaker open right now?
 *
 * Shared by the recall leg and the WRITE leg, so `flushOutbox()` does not
 * spend a full-timeout attempt per queued engram on a host the read leg
 * already knows is down: one host, one opinion about whether it is reachable.
 */
export function isHostInCooldown(
  url: string,
  now: number = Date.now(),
  statePath: string = remoteHealthPath(),
  /** The credential the caller will dial with. Without it only the host-wide
   *  breaker is consulted; with it, that token's own 429 cooldown too (a 429
   *  is per principal). */
  token?: string,
): { inCooldown: boolean; until?: number; reason?: 'breaker' | 'rate_limit' } {
  try {
    const health = readRemoteHealth(statePath)
    const h = health.hosts[normalizeEndpointUrl(url)]
    if (h?.cooldown_until && h.cooldown_until > now) {
      // Host-wide `cooldown_until` is the network breaker; only an older file
      // carries a 429 here (see isLegacyRateLimitCooldown). The skip decision is the same either way.
      return {
        inCooldown: true,
        until: h.cooldown_until,
        reason: isLegacyRateLimitCooldown(h) ? 'rate_limit' : 'breaker',
      }
    }
    const th = token !== undefined ? h?.tokens?.[tokenHealthKey(token)] : undefined
    if (th?.rate_limited_until && th.rate_limited_until > now) {
      return { inCooldown: true, until: th.rate_limited_until, reason: 'rate_limit' }
    }
    return { inCooldown: false }
  } catch {
    // Health state is an optimisation. If it cannot be read, do NOT block the
    // write — a corrupt cache file must not become an outage.
    return { inCooldown: false }
  }
}

/**
 * Record a WRITE-leg failure into the same per-host state the recall leg uses,
 * so a host that only ever fails on writes still opens its breaker.
 *
 * Mirrors the recall leg's accounting: count consecutive network-class
 * failures, open for {@link BREAKER_COOLDOWN_MS} at
 * {@link BREAKER_FAILURE_THRESHOLD}. A success clears the counter.
 */
export function recordWriteOutcome(
  url: string,
  ok: boolean,
  now: number = Date.now(),
  statePath: string = remoteHealthPath(),
): void {
  try {
    const key = normalizeEndpointUrl(url)
    // Read-modify-write of the CURRENT entry under the lock: the change is
    // made against what the file says now, never against an earlier snapshot.
    const update = (): void => {
      const health = readRemoteHealth(statePath)
      const h: HostHealth = { ...(health.hosts[key] ?? {}) }
      if (ok) {
        h.failures = 0
        // The host answered: a run of client_slow results is over.
        h.client_slow_streak = 0
        // A save proves the host reachable, which ends a network cooldown
        // (timeout / unreachable). A host-wide 429 cooldown is the server's
        // own instruction to back off, not a reachability guess: a save does
        // not end it.
        const rateLimited = isLegacyRateLimitCooldown(h) && (h.cooldown_until ?? 0) > now
        if (!rateLimited) {
          delete h.cooldown_until
          delete h.cooldown_opened_at
          delete h.half_open_trial_at
          h.last_state = 'ok'
        }
      } else {
        h.failures = (h.failures ?? 0) + 1
        h.last_state = 'unreachable'
        if (h.failures >= BREAKER_FAILURE_THRESHOLD) {
          h.cooldown_until = now + BREAKER_COOLDOWN_MS
          h.cooldown_opened_at = now
          delete h.half_open_trial_at
        }
      }
      h.updated_at = now
      health.hosts[key] = h
      writeRemoteHealth(statePath, health)
    }
    withRemoteHealthLock(statePath, update, update)
  } catch {
    // Same reasoning as above: never let health bookkeeping fail a write.
  }
}
