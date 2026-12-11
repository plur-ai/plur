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

/** Consecutive network-class failures before the circuit breaker opens for {@link BREAKER_COOLDOWN_MS}. */
export const BREAKER_FAILURE_THRESHOLD = 3
export const BREAKER_COOLDOWN_MS = 5 * 60 * 1000

/** Delay before an open breaker allows one half-open trial read (claimed under lock). */
export const BREAKER_HALF_OPEN_AFTER_MS = 60 * 1000

/** Consecutive `client_slow` timeouts before further ones count against the breaker (so a busy client does not never trip; reset on any reply). */
export const CLIENT_SLOW_STREAK_LIMIT = 3

/** Bounded 404 TTL; long-lived processes must not park a healthy host on `unsupported` indefinitely. */
export const UNSUPPORTED_TTL_MS = 10 * 60 * 1000

/** 429 cooldown when the server sends no usable Retry-After. */
export const RATE_LIMIT_DEFAULT_COOLDOWN_MS = 30 * 1000
/** Cap on honored Retry-After (1h); a header must not park a host longer. */
export const RATE_LIMIT_MAX_COOLDOWN_MS = 60 * 60 * 1000

/** Same (host, state) prints in a hook header at most once per 4h window. */
export const HOOK_HEADER_REPEAT_MS = 4 * 60 * 60 * 1000

/** Max age for showing a recorded per-host outcome as current. */
export const REMOTE_STATUS_TTL_MS = BREAKER_COOLDOWN_MS

/** Network-class states cleared by a successful `/me` probe; `unsupported`, `rate_limited`, and auth states must not be cleared. */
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

/** Per-credential health state keyed by {@link tokenHealthKey}, never by the raw token. */
export interface TokenHealth {
  /** Consecutive 403s for THIS token — 2 required before `forbidden`. */
  forbidden_count?: number
  /** 429 Retry-After cooldown for THIS token (epoch ms). */
  rate_limited_until?: number
}

export interface HostHealth {
  /** Consecutive network-class failures (shared across tokens on the host). */
  failures?: number
  /** Breaker open-until epoch ms (or legacy host-wide 429 cooldown). */
  cooldown_until?: number
  /** Epoch ms when the breaker cooldown opened. */
  cooldown_opened_at?: number
  /** When this cooldown's one trial read was claimed (epoch ms). */
  half_open_trial_at?: number
  /** 404 TTL — `unsupported` while in force. */
  unsupported_until?: number
  /** Consecutive `client_slow` results; reset by any answer. */
  client_slow_streak?: number
  /** Legacy host-wide 403 streak; dropped on next dial. */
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

/** Truncated SHA-256 (16 hex chars) so remote-health.json never holds raw credentials. */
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

/** Atomic best-effort write (never breaks recall on error; use `persistHostChanges` for safe merges). */
export function writeRemoteHealth(path: string, file: RemoteHealthFile): boolean {
  try {
    atomicWrite(path, JSON.stringify(file), { durable: false })
    return true
  } catch {
    return false
  }
}

/** Short retry budget (175ms max) since `withLock` busy-waits synchronously. */
const HEALTH_LOCK_OPTS = { maxRetries: 3, baseDelay: 25 }

/** Run `fn` under the health-file lock; if the lock cannot be acquired, run `fallback` unlocked. */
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

/** Merge only fields changed by this call under lock (counters as deltas; never overwrites `printed_*`). */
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
      // Ignore stale host-level 'ok' if a newer record already landed (per-token state still merges).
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
  withRemoteHealthLock(statePath, readApplyWrite, readApplyWrite)
}

/** True only for legacy host-wide 429 cooldowns (breaker always sets `cooldown_opened_at`, legacy 429 never did). */
export function isLegacyRateLimitCooldown(h: HostHealth): boolean {
  return h.last_state === 'rate_limited' && h.cooldown_opened_at === undefined
}

/** When the current breaker cooldown opened. */
export function cooldownOpenedAt(h: HostHealth): number {
  return h.cooldown_opened_at ?? ((h.cooldown_until ?? 0) - BREAKER_COOLDOWN_MS)
}

/** Claim this cooldown's single half-open trial under lock (`trial`, `free`, or `denied`; fails closed if lock fails). */
export function claimHalfOpenTrial(
  statePath: string, key: string, now: number,
): { result: 'trial' | 'free' | 'denied'; current?: HostHealth } {
  const claim = (): { result: 'trial' | 'free' | 'denied'; current?: HostHealth } => {
    const cur = readRemoteHealth(statePath)
    const ch: HostHealth = cur.hosts[key] ?? {}
    if (!((ch.cooldown_until ?? 0) > now)) return { result: 'free', current: { ...ch } }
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

/** Check whether a host breaker (or token 429 cooldown when `token` is passed) is currently active. */
export function isHostInCooldown(
  url: string,
  now: number = Date.now(),
  statePath: string = remoteHealthPath(),
  token?: string,
): { inCooldown: boolean; until?: number; reason?: 'breaker' | 'rate_limit' } {
  try {
    const health = readRemoteHealth(statePath)
    const h = health.hosts[normalizeEndpointUrl(url)]
    if (h?.cooldown_until && h.cooldown_until > now) {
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
    // Unreadable health state must not block writes.
    return { inCooldown: false }
  }
}

/** Record a write-leg outcome into the shared host breaker (opens even if a host only ever fails writes; success clears). */
export function recordWriteOutcome(
  url: string,
  ok: boolean,
  now: number = Date.now(),
  statePath: string = remoteHealthPath(),
): void {
  try {
    const key = normalizeEndpointUrl(url)
    // Apply under lock against current file state, never an earlier snapshot.
    const update = (): void => {
      const health = readRemoteHealth(statePath)
      const h: HostHealth = { ...(health.hosts[key] ?? {}) }
      if (ok) {
        h.failures = 0
        h.client_slow_streak = 0
        // A write proves reachability, clearing network cooldowns but not a server-instructed legacy 429 cooldown.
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
    // Never let health bookkeeping fail a write.
  }
}
