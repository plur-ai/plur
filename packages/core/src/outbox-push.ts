/**
 * Shared single-entry outbox push, post-delivery reconciliation, and
 * cancel-to-retire state machine used by BOTH `learn()`'s fire-and-forget
 * immediate push and `flushOutbox()`.
 */
import type { Plur } from './index.js'
import { logger } from './logger.js'
import { staysHere, type Leaving } from './may-leave.js'
import {
  addRemoval,
  correctsDelivered,
  holdsMarkedRow,
  recordAttempt,
  removalIds,
  removalOf,
  textHash,
  unmarkSend,
  withdrawUnheard,
  type QueuedWrite,
  type Removal,
  type SentCopy,
} from './outbox-write.js'
import { queuedOutboxKeys } from './plur/helpers.js'
import { classifyRemoteFailure, mayHaveStored } from './remote-failure.js'
import type { StoreEntry } from './schemas/config.js'
import type { Engram } from './schemas/engram.js'
import { normalizeEndpointUrl, type RemoteStore } from './store/remote-store.js'

/** The newest read of the queued rows, with the stamp of the files it came from. */
export interface RowsSeen {
  stamp: string | undefined
  keys: Map<string, string | undefined>
  /** What decides whether each row may leave (`staysHere`). */
  leaving: Map<string, Leaving>
  /** The delivery state each queued row has now. */
  writes?: Map<string, QueuedWrite>
}

export function noteRows(seen: RowsSeen, rows: Engram[]): void {
  seen.keys = queuedOutboxKeys(rows)
  seen.leaving = new Map(rows.map(e => [e.id, e]))
  seen.writes = new Map(rows.filter(e => seen.keys.has(e.id)).map(e => [e.id, (e as any).structured_data._outbox as QueuedWrite]))
}

/** Still carrying an active `_outbox` marker (not retired). */
export function stillQueued(e: Engram | undefined): boolean {
  return !!e && !!(e as any).structured_data?._outbox && e.status !== 'retired'
}

/** Still queued for the exact target `(url, scope)` a push went to. */
export function stillQueuedFor(
  e: Engram | undefined,
  target: { url: string; scope: string } | undefined,
): boolean {
  if (!target || !stillQueued(e)) return false
  const ob = (e as any).structured_data._outbox as { target_url?: string; target_scope?: string }
  return ob.target_scope === target.scope
    && !!ob.target_url && normalizeEndpointUrl(ob.target_url) === normalizeEndpointUrl(target.url)
}

/** Stamp a durable `_retireRemote` entry onto `row` (idempotent). Mutates `row`. */
export function queueRetireRemote(row: Engram, sent: SentCopy, now: string): boolean {
  const sd = { ...(row as { structured_data?: Record<string, unknown> }).structured_data }
  if (!addRemoval(sd, removalOf(sent), now)) return false
  ;(row as { structured_data?: unknown }).structured_data = sd
  return true
}

export interface AdmittedWriteIdentity {
  url: string
  scope: string
  key: string
}

export interface DeliveredReconcileOptions {
  /** What actually reached the server. */
  sent: SentCopy | undefined
  /** Original admitted write identity that authorized the POST. */
  admitted: AdmittedWriteIdentity | undefined
  retiredAt: string
  /** Warning text differs slightly between background learn() logs and flush reports. */
  mode: 'immediate' | 'flush'
}

export type DeliveredReconcileResult =
  | { action: 'remove' }
  | { action: 'keep_mutated'; warning?: string }
  | { action: 'keep_unchanged'; warning?: string }

/**
 * Decide what happens to a fresh on-disk row after its remote POST succeeded.
 *
 * Shared by BOTH `learn()`'s immediate push and `flushOutbox()`'s merge-back so
 * concurrent private marks, edits on the wire, cancellations (forget/rescope),
 * and retargets follow one state machine:
 * 1. Marked private / given named readers on the wire -> keep locally + queue retire (`holdsMarkedRow`).
 * 2. Still queued for this exact admitted write (same scope, url, key) -> hand off (remove).
 * 3. Edited on the wire -> keep locally as correction (`correctsDelivered`).
 * 4. Cancelled or retargeted during push -> keep locally + queue remote copy for retirement.
 *
 * The two paths differ in one state, as they did in 0.25.0: a row another writer rewrote under the
 * SAME key (say, another scope on the row) while it is still queued for the store that took it. The
 * flush keeps it as a correction of the stored copy; the push right after a save hands it off. Neither
 * retires the copy the server has just stored.
 */
export function reconcileDeliveredRow(
  freshRow: Engram,
  opts: DeliveredReconcileOptions,
): DeliveredReconcileResult {
  const { sent, admitted, retiredAt, mode } = opts
  const id = freshRow.id

  // 1. Marked private / given readers while POST was on the wire.
  if (sent && holdsMarkedRow(freshRow, sent, retiredAt)) {
    return {
      action: 'keep_mutated',
      ...(mode === 'flush'
        ? { warning: `${id}: marked private while its text was on the wire. The row stays on this machine, and the copy the server stored is queued for retirement (next flush).` }
        : {}),
    }
  }

  // The push right after a save, in the order 0.25.0 had: an edit under a newer key stays queued as a
  // correction of the delivered version, and a row still queued for this store is handed off.
  if (mode === 'immediate') {
    const sameKey = (freshRow as any).structured_data?._outbox?.idempotency_key === admitted?.key
    if (sent && !sameKey && correctsDelivered(freshRow, sent)) return { action: 'keep_mutated' }
    if (stillQueuedFor(freshRow, admitted)) return { action: 'remove' }
  }

  // 2. Still queued for this exact admitted write -> hand off to server.
  if (admitted
    && freshRow.scope === admitted.scope
    && stillQueuedFor(freshRow, admitted)
    && (freshRow as any).structured_data._outbox.idempotency_key === admitted.key) {
    return { action: 'remove' }
  }

  // 3. Flush: a row still queued for the store that took it, but no longer the write that was
  // admitted, stays queued as a correction of the delivered version (0.25.0 did not ask for a newer key).
  if (sent
    && mode === 'flush'
    && correctsDelivered(freshRow, sent)) {
    return {
      action: 'keep_mutated',
      warning: `${id}: edited while its push was in flight. The server stored the earlier version; the edit is queued as its correction.`,
    }
  }

  // 4. Cancelled locally (forget/rescope) or retargeted to another store while push was in flight.
  const retargeted = stillQueued(freshRow)
  const serverId = sent?.id
  const queuedRetire = !!(serverId && sent?.url) && queueRetireRemote(freshRow, sent, retiredAt)
  const alreadyQueued = !!(serverId && (freshRow as any).structured_data?._retireRemote
    && removalIds((freshRow as any).structured_data._retireRemote as Removal).includes(serverId))

  const warning = mode === 'immediate'
    ? `[plur:outbox] ${id} reached the remote${serverId ? ` as ${serverId}` : ''} after its delivery `
      + (retargeted
        ? `was retargeted to another store during the push. The local record stays queued for the new store`
        : `was cancelled locally (forget/rescope during the push). The local record is kept`)
      + (queuedRetire
        ? `; the old copy is queued for retirement and the next flush retires it.`
        : `; the remote copy must be retired there.`)
    : `${id}: delivery was ${retargeted ? 'retargeted to another store' : 'cancelled locally (forget/rescope)'} `
      + `while the push was in flight, but the remote accepted it${serverId ? ` as ${serverId}` : ''}. `
      + `The local record is kept${retargeted ? ', still queued for the new store' : ''}; `
      + (queuedRetire || alreadyQueued
        ? `the remote copy is queued for retirement (next flush).`
        : `retire the remote copy there if it should not exist.`)

  return { action: queuedRetire ? 'keep_mutated' : 'keep_unchanged', warning }
}

export interface ImmediatePushParams {
  engram: Engram
  remoteDriver: RemoteStore
  storeEntry: StoreEntry | undefined
  scope: string
  pushKey: string
  write: QueuedWrite | undefined
  now: string
  body: string | undefined
  attemptedTokenFp: string | undefined
  rowsSeen: RowsSeen
}

/**
 * Fire-and-forget push started after `learn()`'s local outbox write commits.
 * Claims the entry, POSTs with the persisted idempotency key, records failure
 * bookkeeping on error, or reconciles & removes the local copy on success via
 * {@link reconcileDeliveredRow}.
 */
export function launchImmediateOutboxPush(plur: Plur, params: ImmediatePushParams): void {
  const { engram, remoteDriver, storeEntry, scope, pushKey, write, now, body, attemptedTokenFp, rowsSeen } = params
  plur._afterStoreCommit(() => {
    plur._outboxInFlight.add(engram.id)
    void (async () => {
      if (plur._claimOutboxEntry(engram.id, () => pushKey).status === 'busy') {
        await plur._editQueuedWrite(engram.id, pushKey, unmarkSend)
        return
      }
      // Forgotten, moved, marked private or given readers since the save: not sent.
      if (write && (!(await plur._outboxRowStillQueued(engram.id, pushKey, rowsSeen)) || staysHere(rowsSeen.leaving.get(engram.id)))) {
        await plur._editQueuedWrite(engram.id, pushKey, unmarkSend)
        plur._releaseOutboxClaim(engram.id)
        return
      }

      let serverId: string | undefined
      let maybeTheirs = false
      try {
        const answer = await remoteDriver.appendAndGetServerId(engram, { idempotencyKey: pushKey, body })
        serverId = answer.id
        maybeTheirs = answer.deduplicated === true && !answer.by_key
        plur._noteSeenOnServer([{ id: serverId, scope: engram.scope }])
        if (write) plur._noteDelivered(engram.id, serverId, write.target_url, maybeTheirs)
        plur._countHeldSent(engram)
        plur._noteRemoteWriteSucceeded(remoteDriver.endpointUrl)
      } catch (err) {
        logger.warning(`[plur:outbox] immediate push failed for ${engram.id}, queued for retry: ${(err as Error).message}`)
        await plur._withStoreLock(plur.paths.engrams, async () => {
          const fresh = await plur._loadTargeted([engram.id])
          const target = fresh.find(e => e.id === engram.id) as any
          if (target?.structured_data?._outbox?.idempotency_key === pushKey) {
            recordAttempt(target.structured_data._outbox, classifyRemoteFailure(err), now, attemptedTokenFp, remoteDriver.endpointUrl)
            target.structured_data._outbox.last_error = (err as Error).message
            await plur._updateEngrams(fresh, [target as Engram])
          } else if (target && write && mayHaveStored(classifyRemoteFailure(err))
            && withdrawUnheard(target, { url: write.target_url, scope, key: pushKey, text: textHash(engram.statement) }, now)) {
            await plur._updateEngrams(fresh, [target as Engram])
          }
        })
        plur._releaseOutboxClaim(engram.id)
        return
      }

      // Remote has it. Reconcile against fresh disk state and remove local copy if still queued for this write.
      try {
        await plur._withStoreLock(plur.paths.engrams, async () => {
          const fresh = await plur._primaryStore.load()
          const idx = fresh.findIndex(e => e.id === engram.id)
          if (idx === -1) return
          const sent: SentCopy | undefined = storeEntry
            ? { url: storeEntry.url!, scope, id: serverId, key: pushKey, text: textHash(engram.statement), maybeTheirs }
            : undefined
          const admitted: AdmittedWriteIdentity | undefined = storeEntry
            ? { url: storeEntry.url!, scope, key: pushKey }
            : undefined
          const outcome = reconcileDeliveredRow(fresh[idx], {
            sent,
            admitted,
            retiredAt: new Date().toISOString(),
            mode: 'immediate',
          })
          if (outcome.action === 'remove') {
            fresh.splice(idx, 1)
            await plur._writeEngrams(plur.paths.engrams, fresh, { allowShrink: true })
            await plur._syncIndex()
            return
          }
          if (outcome.action === 'keep_mutated') {
            await plur._updateEngrams(fresh, [fresh[idx]])
          }
          if (outcome.warning) logger.warning(outcome.warning)
        })
      } catch (err) {
        logger.warning(
          `[plur:outbox] ${engram.id} was accepted by the remote but its local copy could not be removed: `
          + `${(err as Error).message}. The next flush will retry it with the same idempotency key.`,
        )
      } finally {
        plur._releaseOutboxClaim(engram.id)
      }
    })().catch(err => {
      logger.warning(`[plur:outbox] background push for ${engram.id} failed unexpectedly: ${(err as Error).message}`)
    }).finally(() => {
      plur._outboxInFlight.delete(engram.id)
    })
  })
}
