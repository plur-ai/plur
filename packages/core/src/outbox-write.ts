/**
 * The rule for a queued write: one idempotency key, one request body. The body
 * is built for the first attempt, kept with the key, and every retry sends it
 * unchanged, because a server that honours keys refuses a key that comes back
 * with other bytes. An edit is a new write under a new key.
 */
import { createHash, randomUUID } from 'crypto'
import { parseEngramEntry } from './engrams.js'
import { FAILURE_POLICY, recordFailure, type FailureRecord, type RemoteFailure } from './remote-failure.js'
import type { Engram } from './schemas/engram.js'
import { buildWireBody, normalizeEndpointUrl } from './store/remote-store.js'

/** The delivery state on a queued row (`structured_data._outbox`). */
export interface QueuedWrite extends FailureRecord {
  target_url: string
  target_scope: string
  queued_at: string
  last_attempt: string
  attempt_count: number
  last_error: string
  last_token_fp?: string
  /** The server the last attempt was for. */
  last_url?: string
  /** Unique per logical write, stable across its retries. */
  idempotency_key?: string
  /** The request body this key belongs to, the server it was built for, and a hash of the content it was built from. */
  body?: string
  body_url?: string
  body_hash?: string
  /** An attempt under this key may have been stored although no usable answer came back. */
  outcome_unknown?: boolean
  /** Keys this row was sent under before an edit, whose outcome is still unknown. */
  unsettled_keys?: string[]
  /** An earlier version of this write that a server holds; this one corrects it. */
  corrects?: { id: string; url: string }
  /** Local-only engrams it supersedes; the body leaves those edges out, and the flush says so. */
  dropped_edges?: string[]
  /** The write it corrects, which has no id on the server yet. */
  waits_for?: string
  /** Its scope was handed to another server with an explicit overwrite. */
  store_changed?: boolean
}

/**
 * Hash of the content this row would put on the wire. Read through the schema,
 * so a row just built and the same row reloaded, with its defaults filled in, agree.
 */
export function contentHash(engram: Engram): string {
  const read = parseEngramEntry({ ...engram, id: 'ENG-2000-01-01-001' }) ?? engram
  return createHash('sha256').update(buildWireBody(read)).digest('hex').slice(0, 32)
}

/** Build the body for the first attempt and keep it with the key. */
export function freezeBody(write: QueuedWrite, engram: Engram, url: string, edges: { ids: string[]; dropped: string[] }): string {
  const corrects = write.corrects && sameServer(write.corrects.url, url) ? [write.corrects.id] : []
  const relations = (engram as { relations?: object }).relations
  write.body = buildWireBody(
    { ...engram, relations: { ...relations, supersedes: [...new Set([...edges.ids, ...corrects])] } } as Engram,
    write.idempotency_key,
  )
  write.body_url = url
  write.body_hash = contentHash(engram)
  write.outcome_unknown = true
  delete write.waits_for
  if (edges.dropped.length > 0) write.dropped_edges = edges.dropped
  else delete write.dropped_edges
  return write.body
}

export function sameServer(a: string, b: string): boolean {
  return normalizeEndpointUrl(a) === normalizeEndpointUrl(b)
}

/** The same server, also after its url was corrected from http to https. */
export function sameServerCorrected(before: string, now: string): boolean {
  if (sameServer(before, now)) return true
  try {
    const a = new URL(normalizeEndpointUrl(before))
    const b = new URL(normalizeEndpointUrl(now))
    return a.protocol === 'http:' && b.protocol === 'https:' && a.hostname === b.hostname && a.pathname === b.pathname
  } catch { return false }
}

/** The last attempt failed on the store's address, and the address has been changed since. */
export function addressCorrected(write: Pick<QueuedWrite, 'last_failure' | 'last_url'>, url: string | undefined): boolean {
  return write.last_failure === 'local' && !!write.last_url && !!url && !sameServer(write.last_url, url)
}

/**
 * The body to send to `url`, or undefined when one has to be built. Content
 * that changed without a new key (a pin, a raised commitment) goes out only if
 * no attempt can have landed; otherwise the first body stands.
 */
export function frozenBody(write: QueuedWrite, engram: Engram, url: string): string | undefined {
  if (!write.body || !write.body_url || !sameServer(write.body_url, url)) return undefined
  if (write.body_hash === contentHash(engram)) return write.body
  return write.outcome_unknown && JSON.parse(write.body).statement === engram.statement ? write.body : undefined
}

/**
 * The row's content or destination was edited: a new key, and the old body is
 * not sent again. `moved`: to another scope, where nothing was sent yet.
 */
export function reviseWrite(write: QueuedWrite, moved: boolean): QueuedWrite {
  const {
    body: _body, body_url: _url, body_hash: _hash, outcome_unknown, last_status: _status, last_failure: _failure,
    write_failures: _failures, unsettled_keys, corrects, waits_for: _waits, dropped_edges: _dropped, store_changed, ...rest
  } = write
  const unsettled = [...(unsettled_keys ?? []), ...(outcome_unknown && write.idempotency_key ? [write.idempotency_key] : [])]
  return {
    ...rest, idempotency_key: randomUUID(), attempt_count: 0, last_error: '',
    ...(moved ? {} : {
      ...(unsettled.length > 0 ? { unsettled_keys: unsettled } : {}),
      ...(corrects ? { corrects } : {}),
      ...(store_changed ? { store_changed } : {}),
    }),
  }
}

/** Record a failed attempt. Only a first attempt the server refused is known not to have landed. */
export function recordAttempt(write: QueuedWrite, failure: RemoteFailure, at: string, tokenFp: string | undefined, url: string | undefined): void {
  if (write.attempt_count === 0 && !FAILURE_POLICY[failure.kind].outcomeUnknown) write.outcome_unknown = false
  write.last_attempt = at
  write.attempt_count += 1
  write.last_token_fp = tokenFp
  if (url !== undefined) write.last_url = normalizeEndpointUrl(url)
  recordFailure(write, failure)
}

/**
 * The server stored a version of this row that has been edited since. When the
 * row is still bound for that server and scope, the edit becomes its
 * correction. False: the delivery was cancelled or moved, and the caller
 * retires the stored copy.
 */
export function correctsDelivered(row: Engram, sent: { url: string; scope: string; id: string | undefined }): boolean {
  const write = (row as { structured_data?: { _outbox?: QueuedWrite } }).structured_data?._outbox
  if (!write || !sent.id || row.status === 'retired' || write.target_scope !== sent.scope || !sameServer(write.target_url, sent.url)) return false
  write.corrects = { id: sent.id, url: sent.url }
  delete write.unsettled_keys
  delete write.body
  return true
}
