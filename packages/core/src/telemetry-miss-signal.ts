// Fire-and-forget anonymized miss-signal telemetry for zero-result / low-score hybrid recalls.
// Privacy invariants: (1) opt-in default-off (`!isTelemetryEnabled()` short-circuits before I/O);
// (2) content- and identifier-free — raw queries are HMAC-hashed locally with a key that never leaves the machine,
// scopes reduce to kind only, and domains reduce to their first dotted segment; (3) never throws.

import { postJson } from './telemetry-flush.js'
import { createHmac } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { isTelemetryEnabled } from './telemetry.js'
import { readOrCreateInstallId } from './telemetry-counters.js'

/** Why a recall counted as a miss. */
export type MissReason = 'no_results' | 'low_score'

export type MissSignalOpts = {
  env?: NodeJS.ProcessEnv
  configPath?: string
  installIdPath?: string
  fetch?: typeof globalThis.fetch
  endpoint?: string
  timeoutMs?: number
  now?: () => Date
}

export type MissSignalInput = {
  /** Raw query — hashed locally, NEVER transmitted. */
  query: string
  /** Scope filter the caller passed, if any (coarse routing label). */
  scope?: string
  /** Domain filter the caller passed, if any. Only its first dotted segment is
   *  transmitted (see domainHead). */
  domain?: string
  /** Number of engrams the recall returned (0 ⇒ no_results). */
  resultCount: number
  /** Top RRF score, or null when no engrams matched. */
  topScore: number | null
}

/** Exact wire shape — these fields and nothing else. */
export type MissSignalPayload = {
  install_id: string
  query_fingerprint: string
  /** Scope KIND only (e.g. 'project', 'group', 'global'), never the user-defined
   *  scope path, which can carry private project/client names. */
  scope_type: string | null
  /** First dotted segment of the domain only (e.g. 'trading'), never the full
   *  user-defined path. */
  domain: string | null
  reason: MissReason
  result_count: number
  date: string
}

/** Recognized scope kinds; unknown labels collapse to `'other'`. */
const KNOWN_SCOPE_KINDS = ['global', 'local', 'project', 'group', 'space', 'user', 'org', 'team']

/** Reduce a scope label to its kind only (`'project:foo'` → `'project'`), dropping private paths. */
export function scopeType(scope: string | undefined | null): string | null {
  if (!scope) return null
  const kind = (scope.includes(':') ? scope.slice(0, scope.indexOf(':')) : scope).trim().toLowerCase()
  return KNOWN_SCOPE_KINDS.includes(kind) ? kind : 'other'
}

const DEFAULT_ENDPOINT = 'https://plur.ai/v1/miss-signal'
const DEFAULT_TIMEOUT_MS = 5000

// RRF floor (sits between 1/61 and 2/61 so single-leg top hits classify as `low_score`); overridable via PLUR_MISS_SCORE_THRESHOLD.
export const DEFAULT_MISS_SCORE_THRESHOLD = 0.025

function resolveThreshold(env: NodeJS.ProcessEnv): number {
  const raw = env.PLUR_MISS_SCORE_THRESHOLD
  if (raw === undefined) return DEFAULT_MISS_SCORE_THRESHOLD
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) ? parsed : DEFAULT_MISS_SCORE_THRESHOLD
}

function resolveEndpoint(opts: MissSignalOpts, env: NodeJS.ProcessEnv): string {
  if (opts.endpoint) return opts.endpoint
  return env.PLUR_MISS_SIGNAL_ENDPOINT ?? DEFAULT_ENDPOINT
}

function defaultInstallIdPath(): string {
  return join(homedir(), '.plur', 'install-id')
}

function utcDate(d: Date): string {
  return d.toISOString().slice(0, 10)
}

/** Normalize then HMAC-SHA-256 the query under this install's key, so a guessed query cannot be confirmed by hashing it. */
export function fingerprintQuery(query: string, key: string): string {
  const normalized = query.trim().toLowerCase().replace(/\s+/g, ' ')
  return createHmac('sha256', key).update(normalized, 'utf8').digest('hex')
}

/** Classify a recall as a miss or hit (pure; telemetry opt-in is checked by `emitMissSignal`). */
export function classifyMiss(
  input: Pick<MissSignalInput, 'resultCount' | 'topScore'>,
  threshold: number = DEFAULT_MISS_SCORE_THRESHOLD,
): MissReason | null {
  if (input.resultCount === 0) return 'no_results'
  if (input.topScore === null) return 'no_results'
  if (input.topScore < threshold) return 'low_score'
  return null
}

/** Reduce a domain to its first dotted segment (`'trading.client.deal'` → `'trading'`), or null. */
export function domainHead(domain: string | undefined | null): string | null {
  if (!domain) return null
  const head = domain.split('.')[0].trim()
  return head === '' ? null : head
}

export function buildMissSignalPayload(
  input: MissSignalInput,
  reason: MissReason,
  installId: string,
  now: Date,
  fingerprintKey: string,
): MissSignalPayload {
  return {
    install_id: installId,
    query_fingerprint: fingerprintQuery(input.query, fingerprintKey),
    scope_type: scopeType(input.scope),
    domain: domainHead(input.domain),
    reason,
    result_count: input.resultCount,
    date: utcDate(now),
  }
}

async function postMissSignal(
  payload: MissSignalPayload,
  opts: MissSignalOpts,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  return postJson(resolveEndpoint(opts, env), payload, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts.fetch ?? globalThis.fetch)
}

/** Emit an anonymized miss-signal if telemetry is opted in and the recall missed; returns true if acked, never throws. */
export async function emitMissSignal(
  input: MissSignalInput,
  opts: MissSignalOpts = {},
): Promise<boolean> {
  const env = opts.env ?? process.env
  if (!isTelemetryEnabled({ env, configPath: opts.configPath })) return false

  const threshold = resolveThreshold(env)
  const reason = classifyMiss(input, threshold)
  if (reason === null) return false // a hit — nothing to signal

  try {
    const installIdPath = opts.installIdPath ?? defaultInstallIdPath()
    const installId = readOrCreateInstallId(installIdPath)
    // Random, owner-only, created once beside the install id; never sent.
    const fingerprintKey = readOrCreateInstallId(join(dirname(installIdPath), 'miss-signal-key'))
    const now = (opts.now ?? (() => new Date()))()
    const payload = buildMissSignalPayload(input, reason, installId, now, fingerprintKey)
    return await postMissSignal(payload, opts, env)
  } catch {
    // Never disturb the recall path.
    return false
  }
}
