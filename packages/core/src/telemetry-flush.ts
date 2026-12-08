// Daily flush + POST /v1/heartbeat; owns the network (gate and counters come from
// sibling modules).
// Privacy invariants (each pinned by a test): default-off install makes zero network
// calls; telemetry-on with no counter file makes zero network calls.
// Flush drains the pending-flush directory on day rollover (`recordEvent` returns true)
// or at exit (`registerFlushOnExit`); no background polling.
// `sendHeartbeat` never throws: on failure it returns false and pending files stay for retry.

import { dirname, join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { isTelemetryEnabled } from './telemetry.js'
import {
  claimPending,
  completeClaim,
  getCounters,
  listPendingDates,
  migrateStaleCounters,
  recoverOrphanClaims,
  releaseClaim,
  settleSpilledEvents,
  type CounterSnapshot,
  type CountersOpts,
} from './telemetry-counters.js'

export type HeartbeatPayload = {
  install_id: string
  version: string
  platform: NodeJS.Platform
  date: string
  learn_count: number
  recall_count: number
  session_count: number
}

export type FlushOpts = CountersOpts & {
  fetch?: typeof globalThis.fetch
  endpoint?: string
  timeoutMs?: number
  packageVersion?: string
}

const DEFAULT_ENDPOINT = 'https://plur.ai/v1/heartbeat'
const DEFAULT_TIMEOUT_MS = 5000

function resolveEndpoint(opts: FlushOpts): string {
  if (opts.endpoint) return opts.endpoint
  const env = opts.env ?? process.env
  return env.PLUR_TELEMETRY_ENDPOINT ?? DEFAULT_ENDPOINT
}

let cachedPackageVersion: string | null = null

function readPackageVersion(): string {
  if (cachedPackageVersion !== null) return cachedPackageVersion
  let resolved: string
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    // src → package root: ../package.json (when running tests against src)
    // dist → package root: ../package.json (when running built)
    const pkgPath = join(here, '..', 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    resolved = typeof pkg.version === 'string' ? pkg.version : 'unknown'
  } catch {
    resolved = 'unknown'
  }
  cachedPackageVersion = resolved
  return resolved
}

export function buildHeartbeatPayload(
  snapshot: CounterSnapshot,
  opts: Pick<FlushOpts, 'env' | 'packageVersion'> = {},
): HeartbeatPayload {
  return {
    install_id: snapshot.installId,
    version: opts.packageVersion ?? readPackageVersion(),
    platform: process.platform,
    date: snapshot.date,
    learn_count: snapshot.learn,
    recall_count: snapshot.recall,
    session_count: snapshot.session,
  }
}

/** POST `payload` as JSON. False when it was not accepted within `timeoutMs`, for any reason; it does not throw. */
export async function postJson(endpoint: string, payload: unknown, timeoutMs: number, fetchImpl = globalThis.fetch): Promise<boolean> {
  if (!fetchImpl) return false
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    return res.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

export async function sendHeartbeat(
  payload: HeartbeatPayload,
  opts: FlushOpts = {},
): Promise<boolean> {
  return postJson(resolveEndpoint(opts), payload, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts.fetch ?? globalThis.fetch)
}

export async function flushIfNeeded(opts: FlushOpts = {}): Promise<void> {
  if (!isTelemetryEnabled({ env: opts.env, configPath: opts.configPath })) return
  // Fold events contended recorders spilled, so a quiet process still ships them.
  settleSpilledEvents(opts)

  const countersPath = opts.countersPath
  // Privacy invariant 2: telemetry-on but no on-disk state → zero network.
  // When countersPath is set (tests), if it's missing AND pending-dir has
  // nothing, we have no data to ship. In production (no countersPath), the
  // pending-dir check below handles the empty case.
  if (countersPath && !existsSync(countersPath) && listPendingDates(opts).length === 0) return

  // Claims left by a flusher that died mid-POST go back into pending first.
  recoverOrphanClaims(opts)

  // Migrate any stale counters.json (e.g. older on-disk layout, or beforeExit
  // firing after midnight on a process that never re-recorded). Adds an entry
  // to pending-dir; the drain loop below ships it.
  migrateStaleCounters(opts)

  // getCounters gives us install_id; we ignore its date/counts and instead
  // ship each pending file as its own heartbeat.
  const baseSnapshot = getCounters(opts)
  if (!baseSnapshot) return

  for (const date of listPendingDates(opts)) {
    // Claim before sending: a concurrent flush cannot send
    // the same day again, and counts merged into <date> during the POST land in
    // a new pending file instead of being deleted with this one.
    const claim = claimPending(date, opts)
    if (!claim) continue
    const pending = claim.counts
    if (!pending) {
      // Malformed; drop the file so we don't loop on it.
      completeClaim(claim)
      continue
    }
    const snapshot: CounterSnapshot = {
      installId: baseSnapshot.installId,
      date: pending.date,
      learn: pending.learn,
      recall: pending.recall,
      session: pending.session,
    }
    const payload = buildHeartbeatPayload(snapshot, opts)
    const ok = await sendHeartbeat(payload, opts)
    if (ok) completeClaim(claim)
    // On failure, the claim is merged back into pending and retried on next flush.
    else releaseClaim(claim, opts)
  }
}

export function registerFlushOnExit(opts: FlushOpts = {}): () => void {
  let fired = false
  const handler = () => {
    if (fired) return
    fired = true
    void flushIfNeeded(opts).catch(() => {})
  }
  process.once('beforeExit', handler)
  return () => {
    process.off('beforeExit', handler)
  }
}
