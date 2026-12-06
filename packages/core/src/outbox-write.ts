/**
 * The rule for a queued write: one idempotency key, one request body. The body
 * is built for the first attempt, kept with the key, and every retry sends it
 * unchanged, because a server that honours keys refuses a key that comes back
 * with other bytes. An edit is a new write under a new key.
 */
import { createHash, randomUUID } from 'crypto'
import { parseEngramEntry } from './engrams.js'
import { mayHaveStored, recordFailure, type FailureRecord, type RemoteFailure } from './remote-failure.js'
import type { Engram } from './schemas/engram.js'
import { buildWireBody, normalizeEndpointUrl } from './store/remote-store.js'
import { staysHere } from './may-leave.js'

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
  /**
   * Sends under this key, counted on disk before each one, and how many of them
   * the server is known not to have stored. Every writer adds to the counts on
   * disk, so two flushes cannot undo each other's record. See {@link mayHaveLanded}.
   */
  sends?: number
  not_stored?: number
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
  // An entry of an older version: what it sent was not counted.
  write.sends ??= write.attempt_count > 0 ? 1 : 0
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
  return mayHaveLanded(write) && JSON.parse(write.body).statement === engram.statement ? write.body : undefined
}

/**
 * The row's content or destination was edited: a new key, and the old body is
 * not sent again. `moved`: to another scope, where nothing was sent yet.
 */
export function reviseWrite(write: QueuedWrite, moved: boolean): QueuedWrite {
  const {
    body: _body, body_url: _url, body_hash: _hash, sends: _sends, not_stored: _notStored, last_status: _status, last_failure: _failure,
    write_failures: _failures, unsettled: _unsettled, corrects, server_edges, waits_for: _waits, dropped_edges: _dropped, store_changed, ...rest
  } = write
  const open = openSends(write).keys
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

/** May a send under this key have been stored, as far as anybody here knows? */
export function mayHaveLanded(write: QueuedWrite): boolean {
  if (write.sends === undefined) return write.attempt_count > 0
  return write.sends > (write.not_stored ?? 0)
}

/** Count a send, on disk, before it is made. */
export function markSend(write: QueuedWrite): void {
  write.sends = (write.sends ?? 0) + 1
}

/** A counted send was not made after all. */
export function unmarkSend(write: QueuedWrite): void {
  write.sends = Math.max(0, (write.sends ?? 0) - 1)
}

/** What a server may hold of this write: rows it is known to hold, and sends whose outcome is unknown. */
export function openSends(write: QueuedWrite): { ids: string[]; keys: Array<{ key: string; text: string }> } {
  const keys = [...(write.unsettled ?? [])]
  if (write.idempotency_key && mayHaveLanded(write)) {
    keys.push({ key: write.idempotency_key, text: write.body ? textHash(JSON.parse(write.body).statement) : '' })
  }
  return { ids: write.corrects?.ids ?? [], keys }
}

export function hasOpenSends(write: QueuedWrite): boolean {
  const { ids, keys } = openSends(write)
  return ids.length > 0 || keys.length > 0
}

/** Record a failed attempt on the entry as it is on disk. Its send was counted by {@link markSend}. */
export function recordAttempt(write: QueuedWrite, failure: RemoteFailure, at: string, tokenFp: string | undefined, url: string | undefined): void {
  if (!mayHaveStored(failure)) write.not_stored = (write.not_stored ?? 0) + 1
  write.attempt_count += 1
  write.last_attempt = at
  write.last_token_fp = tokenFp
  if (url !== undefined) write.last_url = normalizeEndpointUrl(url)
  recordFailure(write, failure)
}

/** Is this the body a retry to `url` sends? */
export function sendsSameBody(write: QueuedWrite, engram: Engram, url: string | undefined): boolean {
  return !!write.body && url !== undefined && !!write.body_url && sameServer(write.body_url, url) && write.body_hash === contentHash(engram)
}

/**
 * A pending removal on a server (`structured_data._retireRemote`): rows known by
 * id, and sends that may have landed, looked up by key. It stays until the
 * server has confirmed each of them is gone or was never there.
 */
export interface Removal extends FailureRecord {
  target_url: string
  target_scope: string
  server_id: string
  more_ids?: string[]
  sends?: Array<{ key: string; text: string }>
  /** Rows with the same text on a server that records no keys: nobody can tell whose they are. */
  maybe_ids?: string[]
  queued_at: string
  last_attempt: string
  attempt_count: number
  last_error: string
  /** A removal on another server or scope, after this one. */
  then?: Removal
}

export const removalIds = (r: Removal): string[] => [...(r.server_id ? [r.server_id] : []), ...(r.more_ids ?? [])]

/** Add to a row's pending removal. Returns whether anything was new. Mutates `sd`. */
export function addRemoval(
  sd: Record<string, unknown>,
  what: { url: string; scope: string; ids: string[]; keys: Array<{ key: string; text: string }> },
  at: string,
): boolean {
  if (!what.url || (what.ids.length === 0 && what.keys.length === 0)) return false
  const add = (r: Removal | undefined): [Removal, boolean] => {
    if (r && (r.target_scope !== what.scope || !sameServer(r.target_url, what.url))) {
      const [then, changed] = add(r.then)
      return [{ ...r, then }, changed]
    }
    const ids = r ? removalIds(r) : [], sends = r?.sends ?? []
    const all = [...new Set([...ids, ...what.ids])], keys = [...sends, ...what.keys.filter(k => !sends.some(x => x.key === k.key))]
    if (r && all.length === ids.length && keys.length === sends.length) return [r, false]
    return [{
      ...(r ?? { queued_at: at, last_attempt: '', attempt_count: 0, last_error: '' }),
      target_url: what.url, target_scope: what.scope, server_id: all[0] ?? '',
      ...(all.length > 1 ? { more_ids: all.slice(1) } : {}), ...(keys.length > 0 ? { sends: keys } : {}),
    }, true]
  }
  const [next, changed] = add(sd._retireRemote as Removal | undefined)
  if (changed) sd._retireRemote = next
  return changed
}

/** What is left of a removal once these ids and keys are settled. */
export function settleRemoval(r: Removal, done: { ids: string[]; keys: string[] }): Removal | undefined {
  const ids = removalIds(r).filter(id => !done.ids.includes(id)), sends = (r.sends ?? []).filter(x => !done.keys.includes(x.key))
  if (ids.length === 0 && sends.length === 0) return r.then
  const { more_ids: _more, sends: _sends, ...rest } = r
  return { ...rest, server_id: ids[0] ?? '', ...(ids.length > 1 ? { more_ids: ids.slice(1) } : {}), ...(sends.length > 0 ? { sends } : {}) }
}

/**
 * The memory was withdrawn (forgotten, marked private, moved away): whatever a
 * server may hold of its queued write is to be removed there. Mutates `sd`.
 */
export function withdrawSent(sd: Record<string, unknown>, write: QueuedWrite, at: string): boolean {
  return addRemoval(sd, { url: write.corrects?.url ?? write.body_url ?? write.last_url ?? write.target_url, scope: write.target_scope, ...openSends(write) }, at)
}

/** A row marked private or given named readers keeps its place in the queue, held, as a new write; what was sent of it is withdrawn. Mutates `sd`. */
export function withdrawHeld(sd: Record<string, unknown>, at: string): boolean {
  const write = sd._outbox as QueuedWrite | undefined
  if (!write || !withdrawSent(sd, write, at)) return false
  sd._outbox = reviseWrite(write, true)
  return true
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
  /** Hash of the statement that was sent. */
  text?: string
  /** It named a memory it already had, without saying that this key stored it. */
  maybeTheirs: boolean
}

/** The removal of a copy the server stored for a send that was cancelled meanwhile. One that may be a teammate's is looked up by key first. */
export function removalOf(sent: SentCopy): Parameters<typeof addRemoval>[1] {
  return { url: sent.url, scope: sent.scope,
    ids: sent.id && !sent.maybeTheirs ? [sent.id] : [],
    keys: sent.maybeTheirs && sent.key ? [{ key: sent.key, text: sent.text ?? '' }] : [] }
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
 * The row was marked private, or given named readers, while its text was on the wire. It stays here,
 * held in the queue under a new key, and the copy the server just stored is
 * queued for retirement. False: not marked.
 */
export function holdsMarkedRow(row: Engram, sent: SentCopy, at: string): boolean {
  const sd = (row as { structured_data?: Record<string, unknown> }).structured_data
  if (!staysHere(row) || !sd?._outbox || !sent.id) return false
  const write = sd._outbox as QueuedWrite
  withdrawSent(sd, write, at)
  addRemoval(sd, removalOf(sent), at)
  // Already a new write if the mark itself withdrew it.
  if (write.idempotency_key === sent.key) sd._outbox = reviseWrite(write, true)
  return true
}

/** The row as a retired one without any of its text, kept only to carry its pending removal on a server. */
export function withoutContent(row: Engram, statement: string): Engram {
  const r = row as Engram & { structured_data?: Record<string, unknown> }
  return {
    id: r.id, statement, type: r.type, scope: r.scope, status: 'retired', version: r.version, activation: r.activation,
    structured_data: { _retireRemote: r.structured_data?._retireRemote },
  } as unknown as Engram
}

/**
 * A send got no usable answer, and its write is no longer the one queued: the
 * memory was withdrawn meanwhile. The removal is listed (again): one settled
 * while the request was on the wire proves nothing. Mutates `row`.
 */
export function withdrawUnheard(row: Engram, sent: Omit<SentCopy, 'id' | 'maybeTheirs'>, at: string): boolean {
  const sd = { ...(row as { structured_data?: Record<string, unknown> }).structured_data }
  const write = row.status === 'retired' ? undefined : sd._outbox as QueuedWrite | undefined
  // Still this write, or an edit that will look the old key up.
  if (!sent.key || write?.idempotency_key === sent.key || write?.unsettled?.some(u => u.key === sent.key)) return false
  if (!addRemoval(sd, { url: sent.url, scope: sent.scope, ids: [], keys: [{ key: sent.key, text: sent.text ?? '' }] }, at)) return false
  ;(row as { structured_data?: unknown }).structured_data = sd
  return true
}

/** One send of a move to a team scope, kept on the source until its outcome is known. */
export interface MoveSend {
  url: string
  scope: string
  key: string
  /** Hash of the statement, and of everything that was sent. */
  text: string
  content: string
  /** The source's scope then. */
  from: string
  /** The caller chose to send it although it is marked private. */
  opted?: true
}

export const movesOf = (row: Engram): MoveSend[] => {
  const m = (row as { structured_data?: { _moving?: unknown } }).structured_data?._moving
  return Array.isArray(m) ? m as MoveSend[] : []
}

/** Replace a row's move record. Mutates `row`. */
export function setMoves(row: Engram, moves: MoveSend[]): void {
  const { _moving: _was, ...sd } = (row as { structured_data?: Record<string, unknown> }).structured_data ?? {}
  if (moves.length > 0) (sd as Record<string, unknown>)._moving = moves
  ;(row as { structured_data?: unknown }).structured_data = Object.keys(sd).length > 0 ? sd : undefined
}

/** Is this send no longer wanted: the source forgotten, moved elsewhere, private or for named readers? */
export function moveWithdrawn(row: Engram, m: MoveSend): boolean {
  const stays = staysHere(row)
  return row.status === 'retired' || row.scope !== m.from || (stays !== null && !(m.opted && stays.why === 'private'))
}

/** Queue the removal of what these sends may have left on a server. Mutates `row`. */
export function removeMoved(row: Engram, sends: MoveSend[], at: string): void {
  const sd = { ...(row as { structured_data?: Record<string, unknown> }).structured_data }
  for (const m of sends) addRemoval(sd, { url: m.url, scope: m.scope, ids: [], keys: [{ key: m.key, text: m.text }] }, at)
  ;(row as { structured_data?: unknown }).structured_data = Object.keys(sd).length > 0 ? sd : undefined
}

/** Turn the sends of withdrawn moves into removals. Mutates `row`; false: nothing to do. */
export function withdrawMoves(row: Engram, at: string): boolean {
  const moves = movesOf(row), gone = moves.filter(m => moveWithdrawn(row, m))
  if (gone.length === 0) return false
  setMoves(row, moves.filter(m => !gone.includes(m)))
  removeMoved(row, gone, at)
  return true
}
