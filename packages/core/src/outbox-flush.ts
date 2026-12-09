/**
 * Outbox batch inspection, selection, routing, retire pass, flush pass, and
 * merge-back. Single-entry push / cancel-to-retire reconciliation lives in
 * `outbox-push.ts` so `learn()` and `flushOutbox()` share one state machine.
 */
import type { Plur } from './index.js'
import { orderBySupersedes } from './outbox-order.js'
import { dismissRemovalEntry, listOutboxEntries, pendingRemovalEntry, persistMissingOutboxKeys } from './outbox/inspect.js'
import { mergeBackFlush } from './outbox/merge-back.js'
import { runPushPass } from './outbox/push-pass.js'
import { runRetirePass } from './outbox/retire-pass.js'
import { selectFlushCandidates } from './outbox/select.js'
import {
  createFlushState,
  supersedesTargets,
  type FlushOutboxResult,
  type OutboxListEntry,
  type PendingRemovalInfo,
  type UploadBatch,
} from './outbox/types.js'

export {
  dismissRemovalEntry,
  listOutboxEntries,
  pendingRemovalEntry,
  persistMissingOutboxKeys,
  type FlushOutboxResult,
  type OutboxListEntry,
  type PendingRemovalInfo,
}

/**
 * Run the claimed outbox flush pass: never posts a row without its idempotency
 * key already saved, holds remote-only saves rather than demoting them, and
 * merges back into a fresh read so concurrent changes survive.
 */
export async function flushOutboxClaimed(
  plur: Plur,
  claimed: Set<string>,
  budget: AbortSignal,
  force: boolean,
  startBudget: () => void,
  entryClaims: Set<string>,
  upload?: UploadBatch,
): Promise<FlushOutboxResult> {
  plur.reloadConfigIfChanged()
  const state = createFlushState(plur, claimed, budget, force, entryClaims, upload)
  const { pending, retiring } = await selectFlushCandidates(state)

  if (pending.length === 0 && retiring.length === 0) {
    return {
      flushed: state.flushed,
      failed: state.failed,
      deferred: state.deferred,
      held: state.held,
      skipped: state.skipped,
      expired_warnings: state.expired_warnings,
    }
  }

  state.marked = await plur._persistMissingOutboxKeys(pending, state.rowsSeen)
  startBudget()

  const ordered = orderBySupersedes(pending, supersedesTargets)
  pending.length = 0
  pending.push(...ordered)

  await runRetirePass(state, retiring)
  await runPushPass(state, pending)
  await mergeBackFlush(state, pending)

  return {
    flushed: state.flushed,
    failed: state.failed,
    deferred: state.deferred,
    held: state.held,
    skipped: state.skipped,
    expired_warnings: state.expired_warnings,
  }
}
