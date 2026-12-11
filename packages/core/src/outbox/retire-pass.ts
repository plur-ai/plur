/**
 * Outbox remote retirement pass (split from outbox-flush.ts).
 */
import { logger } from '../logger.js'
import { removalIds } from '../outbox-write.js'
import { classifyRemoteFailure, recordFailure } from '../remote-failure.js'
import type { Engram } from '../schemas/engram.js'
import { retireStoreFor } from './select.js'
import { retireEntryOf, type OutboxFlushState } from './types.js'

export async function runRetirePass(state: OutboxFlushState, retiring: Engram[]): Promise<void> {
  const { plur, budget, force } = state
  for (const row of retiring) {
    if (budget.aborted) { state.deferred++; continue }
    const entry = retireEntryOf(row)
    if (!entry) continue
    const storeEntry = retireStoreFor(state, entry)
    if (!storeEntry) {
      state.expired_warnings.push(
        `${row.id}: remote copy ${removalIds(entry).join(', ')} is queued for retirement on "${entry.target_scope}", `
        + `but no store with that url and scope is configured — still queued.`,
      )
      state.failed++
      continue
    }
    if (!force && plur._withholdsServer(storeEntry.url!)) { state.deferred++; continue }
    const driver = plur._getRemoteDriver({ url: storeEntry.url!, token: storeEntry.token, scope: storeEntry.scope })
    const done: { ids: string[]; keys: string[] } = { ids: [], keys: [] }
    let maybe: string[] = []
    let removed = false
    const remove = async (id: string): Promise<void> => {
      await driver.removeIdempotent(id)
      removed = true
      plur._appendHistory({
        event: 'engram_retired',
        engram_id: row.id,
        timestamp: plur._now().toISOString(),
        data: { reason: 'withdrawn locally after it was sent', routed_to: 'remote', scope: entry.target_scope, server_id: id, outbox_flush: true },
      })
    }
    try {
      for (const id of removalIds(entry)) { await remove(id); done.ids.push(id) }
      if (entry.sends?.length) {
        if (plur._outboxClaimUntil(row.id, Date.now())) {
          state.retireOutcome.set(row.id, { done, note: () => {} })
          if (removed) state.metadataDirty = true
          state.deferred++
          continue
        }
        const found = await driver.findWrites(entry.sends)
        for (const id of found.ours) await remove(id)
        maybe = found.maybe
        if (maybe.length === 0) done.keys.push(...entry.sends.map(x => x.key))
        else {
          state.expired_warnings.push(`${row.id}: ${maybe.join(', ')} on "${entry.target_scope}" has the text that was withdrawn here. The server does not say who sent it, so it was not removed. If it is yours, retire it there; the next flush then settles this.`)
        }
      }
      state.retireOutcome.set(row.id, { done, note: r => {
        if (maybe.length > 0) { r.maybe_ids = maybe; r.last_attempt = state.now.toISOString(); r.attempt_count += 1; r.last_error = '' }
      } })
      if (maybe.length > 0) state.failed++
      else if (removed) state.flushed++
      else state.metadataDirty = true
    } catch (err) {
      const failure = classifyRemoteFailure(err)
      state.retireOutcome.set(row.id, { done, note: r => {
        r.last_attempt = state.now.toISOString()
        r.attempt_count = (r.attempt_count ?? 0) + 1
        r.last_error = (err as Error).message
        recordFailure(r, failure)
      } })
      state.failed++
      logger.warning(`[plur:outbox] removing what the server holds of ${row.id} failed: ${(err as Error).message}`)
    }
  }
}
