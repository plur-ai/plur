/**
 * Locked 4-pass outbox merge-back and reconciliation against fresh disk state
 * (split from outbox-flush.ts).
 */
import { reconcileDeliveredRow, stillQueued } from '../outbox-push.js'
import {
  sameServer,
  settleRemoval,
  unmarkSend,
  withdrawUnheard,
  withoutContent,
} from '../outbox-write.js'
import type { Engram } from '../schemas/engram.js'
import {
  outboxDataOf,
  outboxEntryOf,
  recordOutboxChange,
  retireEntryOf,
  type OutboxFlushState,
} from './types.js'

export async function mergeBackFlush(state: OutboxFlushState, pending: Engram[]): Promise<void> {
  const { plur } = state

  for (const id of state.demotedIds) {
    if (state.marked.delete(id)) await plur._editQueuedWrite(id, state.demotedKeys.get(id), unmarkSend)
  }
  for (const e of pending) {
    if (!state.marked.has(e.id) || state.admittedWrites.has(e.id)) continue
    recordOutboxChange(state, e, unmarkSend)
    state.metadataDirty = true
  }

  if (state.flushed > 0 || state.failed > 0 || state.metadataDirty) {
    // A queued row that another writer delivered or re-queued during this flush is left out, so a stale snapshot is never written over it.
    const leftToOthers = state.leftToOthers
    const consideredIds = new Set(pending.map(e => e.id).filter(id => !leftToOthers.has(id) || state.changes.has(id)))
    const retiredAt = new Date().toISOString()
    const survivorsById = new Map(state.engrams.filter(e => consideredIds.has(e.id)).map(e => [e.id, e] as const))

    await plur._withStoreLock(plur.paths.engrams, async () => {
      const deliveredOwing = new Set<string>()
      const fresh = await plur._storeAt(plur.paths.engrams).load()
      const merged = fresh
        .filter(e => {
          if (!(consideredIds.has(e.id) && !survivorsById.has(e.id))) return true
          const dest = state.pushedTo.get(e.id)
          const admitted = state.admittedWrites.get(e.id)
          const serverId = state.localToServer.get(e.id)
          const sent = dest && { ...dest, id: serverId, key: admitted?.key, text: state.sentText.get(e.id), maybeTheirs: state.maybeTheirs.has(e.id) }
          const outcome = reconcileDeliveredRow(e, { sent, admitted, retiredAt, mode: 'flush' })
          if (outcome.action === 'remove') {
            const owed = retireEntryOf(e)
            const left = owed && (state.retireOutcome.has(e.id) ? settleRemoval(owed, state.retireOutcome.get(e.id)!.done) : owed)
            if (left) deliveredOwing.add(e.id)
            return !!left
          }
          if (outcome.warning) state.expired_warnings.push(outcome.warning)
          return true
        })
        .map(e => {
          if (deliveredOwing.has(e.id)) return withoutContent(e, '(delivered)')
          const survivor = survivorsById.get(e.id)
          if (!survivor || !stillQueued(e)) return e
          const eSd = outboxDataOf(e)!
          const sSd = outboxDataOf(survivor)
          if (state.demotedIds.has(e.id)) {
            if (eSd._outbox?.idempotency_key !== state.demotedKeys.get(e.id)) return e
            const { _outbox: _gone, ...rest } = eSd
            return { ...e, scope: 'local', visibility: 'private', structured_data: { ...rest, _demoted: sSd?._demoted } } as Engram
          }
          // Failure bookkeeping from a flush attempt never restores an old key onto a row re-queued as a different write.
          const ob = structuredClone(outboxEntryOf(e)!)
          for (const c of state.changes.get(e.id) ?? []) if (ob.idempotency_key === c.key) c.apply(ob)
          return { ...e, structured_data: { ...eSd, _outbox: ob } } as Engram
        })
        .map(e => {
          const lost = state.unheard.get(e.id)
          const row = { ...e }
          return lost && withdrawUnheard(row, lost, retiredAt) ? row : e
        })
        .map(e => {
          const r = state.retireOutcome.get(e.id)
          const eSd = outboxDataOf(e)
          const cur = eSd?._retireRemote
          if (!r || !eSd || !cur) return e
          const { _retireRemote: _cur, ...fSd } = eSd
          const left = settleRemoval(structuredClone(cur), r.done)
          if (left && sameServer(left.target_url, cur.target_url) && left.target_scope === cur.target_scope) r.note(left)
          if (left) fSd._retireRemote = left
          return { ...e, structured_data: Object.keys(fSd).length > 0 ? fSd : undefined } as Engram
        })
      await plur._writeEngrams(plur.paths.engrams, merged, { allowShrink: true })
    }, { retryIfLost: true })
    await plur._syncIndex()
  }

  if (state.idMapDirty) plur._writeOutboxIdMap({ ...plur._readOutboxIdMap(), ...state.persistedIdMap })
}
