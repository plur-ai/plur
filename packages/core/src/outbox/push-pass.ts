/**
 * Outbox remote push pass: policy/sensitivity checks, body freezing, supersedes
 * wiring, and remote POST execution (split from outbox-flush.ts).
 */
import { computeContentHash } from '../content-hash.js'
import { logger } from '../logger.js'
import { staysHere, takeLeaving } from '../may-leave.js'
import { OUTBOX_CLAIM_ERROR_PREFIX } from '../outbox-health.js'
import {
  correctAlso,
  freezeBody,
  frozenBody,
  markSend,
  openSends,
  recordAttempt,
  removalIds,
  reviseWrite,
  sameServer,
  settleRemoval,
  textHash,
  type QueuedWrite,
} from '../outbox-write.js'
import { classifyRemoteFailure, FAILURE_POLICY, mayHaveStored, recordFailure } from '../remote-failure.js'
import { isRemoteOnlyQueued } from '../remote-only-rows.js'
import { recordWriteOutcome, tokenHealthKey } from '../remote-recall.js'
import type { StoreEntry } from '../schemas/config.js'
import type { Engram } from '../schemas/engram.js'
import { safeOrigin, type RemoteStore } from '../store/remote-store.js'
import { heldBack, holdBack, routeFor, warnIfOld } from './select.js'
import {
  credentialKey,
  outboxDataOf,
  outboxEntryOf,
  recordOutboxChange,
  replaceOutboxInPlace,
  retireEntryOf,
  stripOutboxMarker,
  type OutboxFlushState,
} from './types.js'

/** Returns true if the entry passes policy checks; false when held or demoted. */
function checkPushPolicy(
  state: OutboxFlushState,
  engram: Engram,
  outbox: QueuedWrite,
  cleanEngram: Engram,
): boolean {
  const { plur } = state
  const fields = plur._engramContextFields(cleanEngram)
  const scanText = fields ? `${cleanEngram.statement}\n${JSON.stringify(fields)}` : cleanEngram.statement
  const offending = plur._offendingHitsForScope(scanText, outbox.target_scope)

  if (isRemoteOnlyQueued(engram) && !plur._isDeliverableTeamScope(outbox.target_scope)) {
    const why = `held: "${outbox.target_scope}" is not a team scope served by a writable team store; ` +
      'a save from a remote-only folder is never sent elsewhere or kept locally — forget it, or add the team store'
    recordOutboxChange(state, engram, w => { w.last_attempt = state.now.toISOString(); w.last_error = why })
    state.metadataDirty = true
    state.expired_warnings.push(`${engram.id}: remote-only save held — "${outbox.target_scope}" is not a deliverable team scope`)
    state.failed++
    return false
  }
  if (offending.length > 0 && isRemoteOnlyQueued(engram)) {
    // A save from a remote-only folder whose content the target scope forbids is never demoted to a local row.
    const patterns = [...new Set(offending.map(h => h.pattern))].join(', ')
    const why = `held: sensitive content (${patterns}) is now forbidden by scope ${outbox.target_scope}'s policy; ` +
      'a save from a remote-only folder is never kept locally — forget it, or relax the policy'
    recordOutboxChange(state, engram, w => { w.last_attempt = state.now.toISOString(); w.last_error = why })
    state.metadataDirty = true
    state.expired_warnings.push(`${engram.id}: sensitive content (${patterns}) now forbidden by scope ${outbox.target_scope}'s policy — remote-only save held in the queue, not pushed and not kept locally`)
    state.failed++
    return false
  }
  if (offending.length > 0) {
    const patterns = [...new Set(offending.map(h => h.pattern))].join(', ')
    const localIdx = state.engrams.findIndex(e => e.id === engram.id)
    if (localIdx !== -1) {
      const local = state.engrams[localIdx]
      const lsd = { ...(outboxDataOf(local) ?? {}) }
      delete lsd._outbox
      lsd._demoted = { from: outbox.target_scope, to: 'local', patterns }
      local.structured_data = lsd
      local.scope = 'local'
      local.visibility = 'private'
      state.demotedIds.add(engram.id)
      state.demotedKeys.set(engram.id, outbox.idempotency_key)
    }
    state.expired_warnings.push(`${engram.id}: sensitive content (${patterns}) now forbidden by scope ${outbox.target_scope}'s policy — demoted to local/private, not pushed`)
    logger.warning(`[plur:outbox] ${engram.id} held back from "${outbox.target_scope}" — policy tightened since queue-time; demoted to local/private (${patterns}).`)
    state.failed++
    return false
  }
  return true
}

/** Freeze or reuse the wire body and mark the send on disk; returns null if skipped/failed. */
async function prepareFrozenBody(
  state: OutboxFlushState,
  engram: Engram,
  outbox: QueuedWrite,
  cleanEngram: Engram,
  storeEntry: StoreEntry,
  driver: RemoteStore,
  attemptedTokenFp: string | undefined,
): Promise<string | null> {
  const { plur } = state
  let body = frozenBody(outbox, cleanEngram, storeEntry.url!)
  if (body !== undefined) {
    const kept = JSON.parse(body) as Engram
    if (plur._offendingHitsForScope(`${kept.statement}\n${JSON.stringify(plur._engramContextFields(kept) ?? {})}`, outbox.target_scope).length > 0) {
      body = undefined
    }
  }
  if (body === undefined) {
    const changedContent = !!outbox.body && sameServer(outbox.body_url ?? '', storeEntry.url!)
    const open = changedContent ? openSends(outbox).keys : outbox.unsettled ?? []
    let ours: string[] = []
    if (open.length > 0) {
      try {
        const found = await driver.findWrites(open)
        ours = found.ours
        if (found.maybe.length > 0) {
          state.expired_warnings.push(`${engram.id}: possible duplicate on ${safeOrigin(storeEntry.url!)} — ${found.maybe.join(', ')} has the text this memory had before it was edited. `
            + `The server does not say who sent it, so it was left as it is. If it is yours, retire it there.`)
        }
      } catch (err) {
        const failure = classifyRemoteFailure(err)
        recordOutboxChange(state, engram, w => {
          recordFailure(w, failure)
          w.last_error = `could not check what the server holds of an earlier version: ${(err as Error).message}`
          w.last_attempt = state.now.toISOString()
          w.attempt_count += 1
          w.last_token_fp = attemptedTokenFp
        })
        if (FAILURE_POLICY[failure.kind].breaker) recordWriteOutcome(storeEntry.url!, false, Date.now(), plur.remoteHealthStatePath())
        state.failed++
        return null
      }
    }
    // A queued correction whose superseded target cannot be resolved is refused rather than pushed as a half-record.
    const edges = plur._wireSupersedes(cleanEngram, storeEntry.url!, state.engrams, { idMap: state.persistedIdMap, serverKnows: outbox.server_edges })
    if (edges.waits_for) {
      state.expired_warnings.push(
        `${engram.id}: NOT pushed — it supersedes ${edges.waits_for}, which could not be resolved in `
        + `"${outbox.target_scope}". Pushing it would create two live, equally-authoritative records `
        + `for the same fact, and tension scans skip supersedes-linked pairs so nothing would flag it. `
        + `Still queued: it goes once ${edges.waits_for} has been pushed. \`plur outbox\` says if that one needs action first.`,
      )
      if (outbox.waits_for !== edges.waits_for) recordOutboxChange(state, engram, w => { w.waits_for = edges.waits_for })
      state.failed++
      return null
    }
    const url = storeEntry.url!
    const saved = await plur._editQueuedWrite(engram.id, outbox.idempotency_key, w => {
      if (changedContent) replaceOutboxInPlace(w, reviseWrite(w, false))
      correctAlso(w, ours, url)
      delete w.unsettled
      freezeBody(w, cleanEngram, url, edges)
      markSend(w)
    })
    if (!saved) { state.leftToOthers.add(engram.id); return null }
    replaceOutboxInPlace(outbox, saved)
    state.marked.add(engram.id)
    body = outbox.body!
  } else if (!state.marked.has(engram.id)) {
    const saved = await plur._editQueuedWrite(engram.id, outbox.idempotency_key, markSend)
    if (!saved) { state.leftToOthers.add(engram.id); return null }
    replaceOutboxInPlace(outbox, saved)
    state.marked.add(engram.id)
  }
  return body
}

function hasBlockingOwedRetire(state: OutboxFlushState, engram: Engram, outbox: QueuedWrite): boolean {
  const owedRetire = retireEntryOf(engram)
  if (!owedRetire) return false
  const outcome = state.retireOutcome.get(engram.id)
  const left = outcome ? settleRemoval(owedRetire, outcome.done) : owedRetire
  for (let x = left; x; x = x.then) {
    if (x.target_scope === outbox.target_scope && sameServer(x.target_url, outbox.target_url)) {
      state.expired_warnings.push(
        `${engram.id}: NOT pushed yet — its earlier remote copy ${removalIds(owedRetire).join(', ')} must be retired `
        + `first (still queued; the next flush retries both).`,
      )
      state.failed++
      return true
    }
  }
  return false
}

async function deliverEntry(
  state: OutboxFlushState,
  engram: Engram,
  outbox: QueuedWrite,
  cleanEngram: Engram,
  storeEntry: StoreEntry,
  driver: RemoteStore,
  body: string,
  attemptedTokenFp: string | undefined,
): Promise<void> {
  const { plur, budget, upload } = state
  try {
    state.admittedWrites.set(engram.id, { url: outbox.target_url, scope: outbox.target_scope, key: outbox.idempotency_key! })
    const pushed = await driver.appendAndGetServerId(cleanEngram, { signal: budget, idempotencyKey: outbox.idempotency_key, body })
    upload?.results.set(engram.id, {
      id: engram.id,
      outcome: pushed.deduplicated
        ? (pushed.review_required ? 'already_waiting_for_review' : 'already_on_server')
        : pushed.review_required ? 'held_for_review' : 'sent',
      new_id: pushed.id,
    })
    state.pushedTo.set(engram.id, { url: storeEntry.url!, scope: outbox.target_scope })
    state.sentText.set(engram.id, textHash(engram.statement))
    if (pushed?.id) {
      state.localToServer.set(engram.id, pushed.id)
      if (pushed.deduplicated && !pushed.by_key) state.maybeTheirs.add(engram.id)
      state.persistedIdMap[engram.id] = { server_id: pushed.id, url: storeEntry.url!, ...(state.maybeTheirs.has(engram.id) ? { shared: true as const } : {}), at: Date.now() }
      plur._noteSeenOnServer([{ id: pushed.id, scope: outbox.target_scope }])
      state.idMapDirty = true
    }
    recordWriteOutcome(storeEntry.url!, true, Date.now(), plur.remoteHealthStatePath())
    const idx = state.engrams.findIndex(e => e.id === engram.id)
    if (idx !== -1) state.engrams.splice(idx, 1)
    state.flushed++
    plur._appendHistory({
      event: 'engram_created',
      engram_id: engram.id,
      timestamp: plur._now().toISOString(),
      data: { routed_to: 'remote', outbox_flush: true, scope: engram.scope, left: { content_hash: computeContentHash(engram.statement), ...(engram.created_at ? { created_at: engram.created_at } : {}) } },
    })
    plur._countHeldSent(engram)
  } catch (err) {
    const failure = classifyRemoteFailure(err)
    recordOutboxChange(state, engram, w => recordAttempt(w, failure, state.now.toISOString(), attemptedTokenFp, storeEntry.url))
    if (mayHaveStored(failure)) {
      state.unheard.set(engram.id, { url: storeEntry.url!, scope: outbox.target_scope, key: outbox.idempotency_key, text: textHash(engram.statement) })
    }
    if (failure.kind === 'cut') {
      recordOutboxChange(state, engram, w => { w.last_error = 'cut at the flush time budget before the remote answered — retried on the next flush' })
      state.metadataDirty = true
      state.deferred++
      logger.warning(`[plur:outbox] ${engram.id}: flush budget ran out mid-push — left queued for retry`)
      return
    }
    recordOutboxChange(state, engram, w => { w.last_error = (err as Error).message })
    if (failure.status === 429) {
      state.rateLimited.add(credentialKey(storeEntry))
      state.expired_warnings.push(`${safeOrigin(storeEntry.url!)}: rate-limited — the rest of its queue waits for the next flush.`)
    }
    if (FAILURE_POLICY[failure.kind].breaker) recordWriteOutcome(storeEntry.url!, false, Date.now(), plur.remoteHealthStatePath())
    state.failed++
    logger.warning(`[plur:outbox] retry failed for ${engram.id}: ${(err as Error).message}`)
  }
}

async function pushOneEntry(state: OutboxFlushState, engram: Engram): Promise<void> {
  const { plur, rowsSeen, entryClaims } = state
  const outbox = outboxEntryOf(engram)
  if (!outbox) return
  if (!outbox.idempotency_key) {
    state.expired_warnings.push(`${engram.id}: its idempotency key could not be saved — left for the next flush`)
    state.deferred++
    return
  }

  const claim = plur._claimOutboxEntry(engram.id, () => outbox.idempotency_key!)
  if (claim.status === 'busy') {
    if (claim.error) {
      const why = `${OUTBOX_CLAIM_ERROR_PREFIX}${claim.error}`
      recordOutboxChange(state, engram, w => { w.last_error = why })
      state.metadataDirty = true
    }
    state.expired_warnings.push(claim.error
      ? `${engram.id}: its push claim could not be recorded (${claim.error}) — left queued for a later flush`
      : `${engram.id}: another writer is pushing it right now — left to that writer`)
    state.deferred++
    return
  }
  entryClaims.add(engram.id)

  if (!(await plur._outboxRowStillQueued(engram.id, outbox.idempotency_key, rowsSeen))) {
    state.leftToOthers.add(engram.id)
    return
  }
  const current = rowsSeen.writes?.get(engram.id)
  if (current && current !== outbox) replaceOutboxInPlace(outbox, structuredClone(current))
  const asNow = rowsSeen.leaving.get(engram.id)
  if (asNow) takeLeaving(engram, asNow)

  if (hasBlockingOwedRetire(state, engram, outbox)) return

  plur.reloadConfigIfChanged()
  warnIfOld(state, engram, outbox)
  const route = routeFor(state, engram, outbox)
  if (!('storeEntry' in route)) { holdBack(state, route); return }
  const { storeEntry } = route
  if (heldBack(state, outbox, storeEntry)) { state.held++; return }
  const attemptedTokenFp = storeEntry.token ? tokenHealthKey(storeEntry.token) : undefined

  const driver = plur._getRemoteDriver({ url: storeEntry.url!, token: storeEntry.token, scope: storeEntry.scope })
  if (staysHere(engram, engram.commitment !== 'draft' || await plur._takesDrafts(driver))) {
    state.expired_warnings.push(`${engram.id}: NOT pushed — it is a draft waiting for review, and ${safeOrigin(storeEntry.url!)} does not take drafts. Approve it and it is sent.`)
    state.held++
    return
  }

  const cleanEngram = stripOutboxMarker(engram)
  if (!checkPushPolicy(state, engram, outbox, cleanEngram)) return

  const body = await prepareFrozenBody(state, engram, outbox, cleanEngram, storeEntry, driver, attemptedTokenFp)
  if (body === null) return

  for (const t of outbox.dropped_edges ?? []) {
    state.expired_warnings.push(
      `${engram.id}: supersedes ${t}, which lives only in the local store, or which the server already had from somebody else — that edge cannot be `
      + `represented on ${storeEntry.url} and was dropped from the pushed copy. The local record keeps it.`,
    )
  }
  if (!(await plur._outboxRowStillQueued(engram.id, outbox.idempotency_key!, rowsSeen))) { state.leftToOthers.add(engram.id); return }
  const last = rowsSeen.leaving.get(engram.id)
  if (last) takeLeaving(engram, last)
  if (staysHere(engram, engram.commitment !== 'draft' || await plur._takesDrafts(driver))) {
    holdBack(state, staysHere(engram) === null ? { skip: 'failed' } : routeFor(state, engram, outbox) as { skip: 'failed'; warning?: string })
    return
  }

  await deliverEntry(state, engram, outbox, cleanEngram, storeEntry, driver, body, attemptedTokenFp)
}

export async function runPushPass(state: OutboxFlushState, pending: Engram[]): Promise<void> {
  for (const engram of pending) {
    if (state.budget.aborted) { state.deferred++; continue }
    await pushOneEntry(state, engram)
  }
}
