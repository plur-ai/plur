import { logger } from '../logger.js'
import { staysHere } from '../may-leave.js'
import { STORED_PRIVATE_REASON } from '../visibility.js'
import { safeOrigin } from './authenticated-fetch.js'
import { PlurError } from '../errors.js'

/**
 * Remote-store error classes, token-env diagnostics, endpoint URL
 * normalisation, send-boundary assertions, and process-wide host circuit
 * breaker (split from store/remote-store.ts).
 */

// Truncate and strip control chars from server error bodies before persisting
// (_outbox.last_error) or throwing them. Only \x00-\x1F and \x7F are replaced, so
// localised text stays readable. Truncation is by CODE POINT (no lone surrogates in
// YAML) and runs AFTER substitution.
export function sanitiseResponseBody(raw: string): string {
  const cleaned = raw.replace(/[\x00-\x1F\x7F]/g, '?')
  return Array.from(cleaned).slice(0, 200).join('')
}

/**
 * Canonical endpoint identity for a configured remote URL: `https://x.com`,
 * `https://x.com/` and `https://x.com/sse` (and `:443`) name the same server.
 * Every identity comparison (endpoint dedup, addStore, /me metadata matching) must
 * use this fold. Scheme/host are lowercased, default port, userinfo and fragment
 * dropped; a base path keeps its case, less a trailing `/sse` and slash.
 * Comparison-time only: NEVER rewrite a stored config value with the normalized form.
 */
export function normalizeEndpointUrl(url: string): string {
  const foldPath = (p: string): string => p.replace(/\/sse\/?$/, '').replace(/\/$/, '')
  let u: URL
  try { u = new URL(url) } catch { return foldPath(url) }
  // URL-parsed: scheme and host case-folded, the
  // scheme's default port dropped, userinfo and fragment never part of it.
  // The base path keeps its case; only a trailing /sse and slash fold.
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return foldPath(url)
  return `${u.protocol}//${u.host}${foldPath(u.pathname)}${u.search}`
}

// ── Host-level failure breaker ──────────────────────────────────────────────
// Process-wide memory of origins that failed at the NETWORK level; for a cooldown
// the PASSIVE read path (load() paging) fast-fails to its cache. fetchBounded
// (writes, /me, retries) marks and clears but NEVER fast-fails — its probes are the
// recovery signal. HTTP responses never trip it. Per-process, not persisted.
const HOST_DOWN_COOLDOWN_MS = 60_000
const downHosts = new Map<string, number>()

function hostKey(url: string): string {
  try { return new URL(url).origin } catch { return url }
}

export function markRemoteHostDown(url: string, at: number = Date.now()): void {
  const key = hostKey(url)
  if (!downHosts.has(key)) {
    logger.warning(
      `[plur:remote-store] ${key} failed at the network level — fast-failing every store on this host for ${HOST_DOWN_COOLDOWN_MS / 1000}s`,
    )
  }
  downHosts.set(key, at)
}

/** Milliseconds of cooldown remaining for this URL's host; 0 = host is not marked down. */
export function remoteHostDownRemainingMs(url: string, now: number = Date.now()): number {
  const at = downHosts.get(hostKey(url))
  if (at === undefined) return 0
  const remaining = HOST_DOWN_COOLDOWN_MS - (now - at)
  if (remaining <= 0) {
    downHosts.delete(hostKey(url))
    return 0
  }
  return remaining
}

/** A network-level SUCCESS against the host clears its down mark — the recovery half of the breaker. */
export function clearRemoteHostDown(url: string): void {
  downHosts.delete(hostKey(url))
}

/** Test seam. */
export function _resetRemoteHostBreaker(): void {
  downHosts.clear()
}

/**
 * Thrown when a bounded request misses its deadline, at ANY phase.
 *
 * A distinct type rather than a message: `existsById()` has to re-word a
 * timeout in its own terms, and matching on the text of another function's
 * error is the kind of coupling that breaks silently when the wording changes.
 */
export class RemoteTimeoutError extends PlurError {
  constructor(url: string, ms: number) {
    super('remote_timeout', `request to ${url} timed out after ${ms}ms`)
    this.name = 'RemoteTimeoutError'
  }
}

/**
 * The CALLER's budget ran out, not the remote's.
 *
 * Distinct from {@link RemoteTimeoutError} on purpose: a request cut because a
 * hook had 1.5s left says nothing about whether the host is reachable, so it
 * must not mark the host down or feed the circuit breaker.
 */
export class RemoteAbortedError extends PlurError {
  constructor(url: string) {
    super('remote_aborted', `request to ${url} was cut at the caller's time budget`)
    this.name = 'RemoteAbortedError'
  }
}

/**
 * A write was asked to send an engram whose stored visibility is `private`.
 * Nothing was sent. Not a server answer and not retryable: the row stays on
 * this machine until the user chooses to share it.
 */
export class PrivateEngramNotSentError extends PlurError {
  constructor(id: string, reason: string = STORED_PRIVATE_REASON) {
    super('private_engram_not_sent', `Engram ${id} was not sent: ${reason}, so it stays on this machine.`)
    this.name = 'PrivateEngramNotSentError'
  }
}

/**
 * Text from a local file store was about to go to a server. Nothing was sent:
 * such a row belongs to that file, whatever id it shares with a server's.
 */
export class FileStoreEngramNotSentError extends PlurError {
  constructor(id: string) {
    super('file_store_engram_not_sent', `Engram ${id} was not sent: it belongs to a local file store, not to this server.`)
    this.name = 'FileStoreEngramNotSentError'
  }
}

/** A draft was about to go to a server that does not say it takes drafts. Nothing was sent. */
export class DraftNotAcceptedError extends PlurError {
  constructor(id: string, url: string) {
    super('draft_not_accepted', `Engram ${id} was not sent: it is a draft waiting for review, and ${safeOrigin(url)} does not take drafts. Approve it first.`)
    this.name = 'DraftNotAcceptedError'
  }
}

/**
 * A row the loader read from a `stores[].path` file: stamped with a store, and
 * not as a server's. With `stores`, the stamp must name a configured file store.
 */
export function isFileStoreRow(row: unknown, stores?: ReadonlyArray<{ path?: string; scope?: string }>): boolean {
  const r = row as { _storeScope?: unknown; _fromRemoteStore?: unknown } | null | undefined
  return typeof r?._storeScope === 'string' && r._fromRemoteStore !== true
    && (!stores || stores.some(s => !!s.path && s.scope === r._storeScope))
}

/** The last gate before the wire, for every request that carries a memory's text. */
export function assertMaySend(row: { id?: unknown; visibility?: unknown; readers?: unknown }, scope: string): void {
  const stays = staysHere(row)
  if (stays) throw new PrivateEngramNotSentError(String(row.id), stays.reason)
  // A stamp naming this store's own scope is no evidence of a file; the engine, which knows the config, decides that one.
  if (isFileStoreRow(row) && (row as { _storeScope?: unknown })._storeScope !== scope) throw new FileStoreEngramNotSentError(String(row.id))
}

/**
 * The remote answered a write with a non-2xx status.
 *
 * The status is carried as a field so the outbox can record it and
 * tell a refusal (403) from a transient failure (503) without parsing prose.
 */
export class RemoteHttpError extends PlurError {
  readonly status: number
  /** Server-reported `error` code from the response body, if present. */
  readonly serverCode?: string
  /**
   * @param code the body's own `error` code, read before the body was shortened for display.
   */
  constructor(status: number, message: string, code?: string) {
    super(code ?? 'remote_http', message)
    this.name = 'RemoteHttpError'
    this.status = status
    if (code !== undefined) this.serverCode = code
  }
}

/** The server answered 2xx with an unusable answer (an invalid id). */
export class RemoteProtocolError extends PlurError {
  constructor(message: string) {
    super('remote_protocol', message)
    this.name = 'RemoteProtocolError'
  }
}

/**
 * A remote store whose token comes from an environment variable (`token_env`)
 * that is unset or empty where PLUR runs. Thrown before any request is
 * made, so no unauthenticated call reaches the server. The
 * message names the variable to set and never suggests writing the token into
 * config.yaml — that would undo the reference.
 */
export class TokenEnvUnsetError extends PlurError {
  override readonly code = 'token_env_unset' as const
  constructor(readonly variable: string, readonly scope: string) {
    super('token_env_unset', tokenEnvUnsetMessage(variable, scope))
    this.name = 'TokenEnvUnsetError'
  }
}

/** The one wording for an unset `token_env` variable, on every surface. */
export function tokenEnvUnsetMessage(variable: string, scope: string): string {
  return `the token for ${scope} comes from the environment variable ${variable}, which is unset or empty where PLUR runs — ` +
    `set ${variable} there and run again (PLUR stores only the variable's name, never the token)`
}

/**
 * The doctor's check detail for a store whose `token_env` variable is unset —
 * one wording for `plur doctor` and `plur_doctor`.
 */
export function tokenEnvUnsetDetail(variable: string, scope: string): string {
  return `NO TOKEN — ${tokenEnvUnsetMessage(variable, scope)}. Team-scoped writes are queuing to the outbox.`
}

/**
 * The doctor's fix for that store, on both doctors. A running editor or MCP
 * server keeps the environment it started with, so it must be restarted to
 * see the variable.
 */
export function tokenEnvUnsetFix(url: string, variable: string): string {
  return `Remote ${url}: set the environment variable ${variable} where PLUR runs (your shell profile, or the env of the editor's MCP server), ` +
    'then restart the editor or its MCP server so it picks the variable up. Queued engrams flush on the next session start, or run `plur outbox --flush`.'
}

/** Finds the variable named by {@link tokenEnvUnsetMessage} in recorded error text. */
export const TOKEN_ENV_UNSET_RE = /environment variable (\S+), which is unset or empty/

export function outOfScopeMessage(url: string, rows: number): string {
  return `[plur:remote-store] ${safeOrigin(url)} sent ${rows} row(s) outside the scopes asked for — DROPPED.`
}
