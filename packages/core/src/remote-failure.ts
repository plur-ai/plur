/**
 * What a failed request to a team server means, decided once.
 *
 * `classifyRemoteFailure` names the kind from the error itself: its type, or
 * the HTTP status the server answered. Text a server sent is not consulted, so
 * a body that mentions "401" cannot make a 422 look like a rejected key.
 * `FAILURE_POLICY` says what each kind means for the queue, the host breaker
 * and the reason code a save reports. The outbox keeps the evidence on the
 * queued write (`last_status`, or `last_failure` when there was no status) and
 * every later reader derives the kind from that.
 */
import { RemoteConfigurationError } from './store/authenticated-fetch.js'
import {
  DraftNotAcceptedError, FileStoreEngramNotSentError, PrivateEngramNotSentError, RemoteAbortedError, RemoteHttpError, RemoteProtocolError, RemoteRequestError,
  RemoteTimeoutError, TokenEnvUnsetError,
} from './store/remote-store.js'

export type RemoteFailureKind =
  /** The store's address or key has to change here: the request was not built, not sent, or redirected. */
  | 'local'
  /** No answer: connection refused, DNS, TLS, a dropped socket. */
  | 'transport'
  /** The request deadline passed. */
  | 'timeout'
  /** The caller's own time budget ran out. */
  | 'cut'
  /** 408, 425, 429. */
  | 'rate_limit'
  /** 502, 503, 504: the host or its proxy is down. */
  | 'unavailable'
  /** 500 and any other 5xx: the server failed on this request. */
  | 'server'
  | 'auth'
  | 'forbidden'
  | 'not_found'
  /** Any other 4xx: the server refuses this content. */
  | 'invalid'
  /** 409: the idempotency key was used with another body. */
  | 'key_conflict'
  /** An answer this client cannot use (a 2xx with an invalid id). */
  | 'protocol'

export interface RemoteFailure {
  kind: RemoteFailureKind
  status?: number
  code?: string
  /** No connection was made. */
  notSent?: true
}

const NO_CONNECTION: ReadonlySet<unknown> = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])

/** May the server have stored the write? Not when nothing reached it, and not when it answered that it did not take the request. */
export function mayHaveStored(failure: RemoteFailure): boolean {
  return FAILURE_POLICY[failure.kind].outcomeUnknown === true && !failure.notSent
    && failure.kind !== 'rate_limit' && failure.status !== 503
}

export interface FailurePolicy {
  /** `needs_action`: a retry cannot fix it, a person must act. */
  state: 'retrying' | 'needs_action'
  /** Counts toward the per-host breaker: evidence that the HOST is down. */
  breaker: boolean
  /** Repeated on one write it backs off, then needs action: the cause is that write. */
  perWrite?: true
  /** The server may have stored the write although no usable answer came back. */
  outcomeUnknown?: true
  reason_code: 'auth_rejected' | 'unreachable' | 'server_error' | 'not_sent'
}

export const FAILURE_POLICY: Readonly<Record<RemoteFailureKind, FailurePolicy>> = {
  local: { state: 'needs_action', breaker: false, reason_code: 'not_sent' },
  transport: { state: 'retrying', breaker: true, outcomeUnknown: true, reason_code: 'unreachable' },
  timeout: { state: 'retrying', breaker: true, outcomeUnknown: true, reason_code: 'unreachable' },
  cut: { state: 'retrying', breaker: false, outcomeUnknown: true, reason_code: 'unreachable' },
  rate_limit: { state: 'retrying', breaker: false, outcomeUnknown: true, reason_code: 'server_error' },
  unavailable: { state: 'retrying', breaker: true, outcomeUnknown: true, reason_code: 'server_error' },
  server: { state: 'retrying', breaker: false, perWrite: true, outcomeUnknown: true, reason_code: 'server_error' },
  auth: { state: 'needs_action', breaker: false, reason_code: 'auth_rejected' },
  forbidden: { state: 'needs_action', breaker: false, reason_code: 'auth_rejected' },
  not_found: { state: 'needs_action', breaker: false, reason_code: 'server_error' },
  invalid: { state: 'needs_action', breaker: false, reason_code: 'server_error' },
  key_conflict: { state: 'needs_action', breaker: false, outcomeUnknown: true, reason_code: 'server_error' },
  protocol: { state: 'retrying', breaker: false, perWrite: true, outcomeUnknown: true, reason_code: 'server_error' },
}

/** `perWrite` failures after which a queued write needs a person. */
export const PER_WRITE_FAILURE_LIMIT = 5
const PER_WRITE_BACKOFF_MS = 60_000

/** How long an automatic flush leaves a write after its nth `perWrite` failure in a row: 0, 1, 2, 4 minutes. */
export function perWriteBackoffMs(failures: number): number {
  return failures < 2 ? 0 : PER_WRITE_BACKOFF_MS * 2 ** Math.min(failures - 2, 10)
}

export function failureKindOfStatus(status: number): RemoteFailureKind {
  if (status === 401) return 'auth'
  if (status === 403) return 'forbidden'
  if (status === 404 || status === 410) return 'not_found'
  if (status === 408 || status === 425 || status === 429) return 'rate_limit'
  if (status === 409) return 'key_conflict'
  if (status === 502 || status === 503 || status === 504) return 'unavailable'
  if (status >= 500) return 'server'
  if (status >= 400) return 'invalid'
  return 'protocol'
}

export function classifyRemoteFailure(err: unknown): RemoteFailure {
  if (err instanceof RemoteHttpError) {
    return { kind: failureKindOfStatus(err.status), status: err.status, ...(err.serverCode ? { code: err.serverCode } : {}) }
  }
  if (err instanceof RemoteAbortedError) return { kind: 'cut' }
  if (err instanceof RemoteTimeoutError) return { kind: 'timeout' }
  if (err instanceof RemoteProtocolError) return { kind: 'protocol' }
  if (err instanceof RemoteConfigurationError || err instanceof RemoteRequestError || err instanceof TokenEnvUnsetError || err instanceof PrivateEngramNotSentError || err instanceof FileStoreEngramNotSentError || err instanceof DraftNotAcceptedError) return { kind: 'local' }
  const cause = (err as { cause?: { code?: unknown; errors?: Array<{ code?: unknown }> } } | null)?.cause
  const codes = cause?.errors?.map(e => e.code) ?? [cause?.code]
  return { kind: 'transport', ...(codes.length > 0 && codes.every(c => NO_CONNECTION.has(c)) ? { notSent: true as const } : {}) }
}

/** The server refused the credential or the access it gives (401, 403). */
export function isAuthFailure(failure: RemoteFailure): boolean {
  return FAILURE_POLICY[failure.kind].reason_code === 'auth_rejected'
}

/** What a queued write remembers of its last failed attempt. */
export interface FailureRecord {
  last_status?: number
  last_failure?: RemoteFailureKind
  /** `perWrite` failures since the last clear answer. One that got no answer in between does not restart the count. */
  write_failures?: number
}

/** Record `failure` on a queue entry, replacing whatever the attempt before it left. */
export function recordFailure(entry: FailureRecord, failure: RemoteFailure): void {
  const policy = FAILURE_POLICY[failure.kind]
  const failures = policy.perWrite ? (entry.write_failures ?? 0) + 1 : policy.state === 'retrying' ? entry.write_failures : undefined
  delete entry.last_status
  delete entry.last_failure
  delete entry.write_failures
  if (failure.status !== undefined) entry.last_status = failure.status
  else entry.last_failure = failure.kind
  if (failures !== undefined) entry.write_failures = failures
}
