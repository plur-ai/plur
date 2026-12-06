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
import { isStoredPrivate } from './visibility.js'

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
  /** A send under this key may have been stored although no usable answer came back. Saved before every send. */
  outcome_unknown?: boolean
  /** Earlier versions of this row whose outcome is still unknown: the key each was sent under, and a hash of its text. */
  unsettled?: Array<{ key: string; text: string }>
  /** Earlier versions of this write that a server holds; this one corrects them. */
  corrects?: { ids: string[]; url: string }
  /** Ids it supersedes that only the server knows, as the caller gave them. */
  server_edges?: string[]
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

/** A write's supersedes edges, as ids on one server. */
export interface WireEdges {
  ids: string[]
  /** Targets that live only on this machine: left out of the body. */
  dropped: string[]
  /** Those of `ids` that only the server knows. */
  kept: string[]
  /** A target with no id on the server yet; the write waits for it. */
  waits_for?: string
}

/** Hash of a statement, to recognise it in a server's listing without keeping the text. */
export function textHash(statement: string): string {
  return createHash('sha256').update(statement).digest('hex')
}

/** Build the body for the first attempt and keep it with the key. */
export function freezeBody(write: QueuedWrite, engram: Engram, url: string, edges: WireEdges): string {
  const corrects = write.corrects && sameServer(write.corrects.url, url) ? write.corrects.ids : []
  const relations = (engram as { relations?: object }).relations
  write.body = buildWireBody(
    { ...engram, relations: { ...relations, supersedes: [...new Set([...edges.ids, ...corrects])] } } as Engram,
    write.idempotency_key,
  )
  write.body_url = url
  write.body_hash = contentHash(engram)
  write.outcome_unknown = true
  delete write.waits_for
  if (edges.kept.length > 0) write.server_edges = edges.kept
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
    body, body_url: _url, body_hash: _hash, outcome_unknown, last_status: _status, last_failure: _failure,
    write_failures: _failures, unsettled, corrects, server_edges, waits_for: _waits, dropped_edges: _dropped, store_changed, ...rest
  } = write
  const open = [...(unsettled ?? []), ...(outcome_unknown && body && write.idempotency_key
    ? [{ key: write.idempotency_key, text: textHash(JSON.parse(body).statement) }] : [])]
  return {
    ...rest, idempotency_key: randomUUID(), attempt_count: 0, last_error: '',
    ...(server_edges ? { server_edges } : {}),
    ...(moved ? {} : {
      ...(open.length > 0 ? { unsettled: open } : {}),
      ...(corrects ? { corrects } : {}),
      ...(store_changed ? { store_changed } : {}),
    }),
  }
}

/**
 * Record a failed attempt. A refusal says this send did not land, and nothing
 * about the ones before it: `earlierSend` says whether one of those may have.
 */
export function recordAttempt(write: QueuedWrite, failure: RemoteFailure, at: string, tokenFp: string | undefined, url: string | undefined, earlierSend: boolean): void {
  write.outcome_unknown = earlierSend || FAILURE_POLICY[failure.kind].outcomeUnknown === true
  write.last_attempt = at
  write.attempt_count += 1
  write.last_token_fp = tokenFp
  if (url !== undefined) write.last_url = normalizeEndpointUrl(url)
  recordFailure(write, failure)
}

/** Is this the body a retry to `url` sends, with its send not marked yet? */
export function needsSendMark(write: QueuedWrite, engram: Engram, url: string | undefined): boolean {
  return !!write.body && write.outcome_unknown !== true && url !== undefined && !!write.body_url
    && sameServer(write.body_url, url) && write.body_hash === contentHash(engram)
}

/** This write corrects these rows of the server at `url` as well. */
export function correctAlso(write: QueuedWrite, ids: string[], url: string): void {
  if (ids.length === 0) return
  const known = write.corrects && sameServer(write.corrects.url, url) ? write.corrects.ids : []
  write.corrects = { ids: [...new Set([...known, ...ids])], url }
}

/** What the server answered a send with. */
export interface SentCopy {
  url: string
  scope: string
  id: string | undefined
  key: string | undefined
  /** It named a memory it already had, without saying that this key stored it. */
  maybeTheirs: boolean
}

/** The pending deletion of a copy the server stored for a send that was cancelled meanwhile. */
export function retireTarget(sent: SentCopy): { target_url: string; target_scope: string; server_id: string; verify_key?: string } {
  return { target_url: sent.url, target_scope: sent.scope, server_id: sent.id ?? '', ...(sent.maybeTheirs ? { verify_key: sent.key ?? '' } : {}) }
}

/**
 * The server stored a version of this row that has been edited since. When the
 * row is still bound for that server and scope, the edit becomes its
 * correction. False: the delivery was cancelled or moved, and the caller
 * retires the stored copy.
 */
export function correctsDelivered(row: Engram, sent: SentCopy): boolean {
  const write = (row as { structured_data?: { _outbox?: QueuedWrite } }).structured_data?._outbox
  if (!write || !sent.id || row.status === 'retired' || write.target_scope !== sent.scope || !sameServer(write.target_url, sent.url)) return false
  // A memory the server already had may be a teammate's: the sent version stays
  // unsettled, and the next flush looks its key up.
  if (!sent.maybeTheirs) {
    correctAlso(write, [sent.id], sent.url)
    // The version just stored is settled; older ones are not.
    const open = (write.unsettled ?? []).filter(u => u.key !== sent.key)
    if (open.length > 0) write.unsettled = open
    else delete write.unsettled
  }
  delete write.body
  return true
}

/**
 * The row was marked private while its text was on the wire. It stays here,
 * held in the queue under a new key, and the copy the server just stored is
 * queued for retirement. False: not marked.
 */
export function holdsMarkedRow(row: Engram, sent: SentCopy, at: string): boolean {
  const sd = (row as { structured_data?: { _outbox?: QueuedWrite; _retireRemote?: unknown } }).structured_data
  if (!isStoredPrivate(row) || !sd?._outbox || !sent.id) return false
  sd._outbox = reviseWrite(sd._outbox, true)
  sd._retireRemote ??= { ...retireTarget(sent), queued_at: at, last_attempt: '', attempt_count: 0, last_error: '' }
  return true
}
