/**
 * Outbox withdrawal prep, candidate routing, backoff checks, and batch
 * selection (split from outbox-flush.ts).
 */
import { staysHere } from '../may-leave.js'
import { hasWithdrawnMove, readMoves } from '../move-record.js'
import { classifyOutboxFailure, credentialChanged, recordedFailureKind } from '../outbox-health.js'
import { noteRows, stillQueued } from '../outbox-push.js'
import {
  addressCorrected,
  hasOpenSends,
  sameServerCorrected,
  withdrawHeld,
  type QueuedWrite,
  type Removal,
} from '../outbox-write.js'
import { READERS_STAY_REASON } from '../readers.js'
import { FAILURE_POLICY, perWriteBackoffMs } from '../remote-failure.js'
import { isHostInCooldown, tokenHealthKey } from '../remote-recall.js'
import type { StoreEntry } from '../schemas/config.js'
import type { Engram } from '../schemas/engram.js'
import { resolveScopeTarget } from '../store-resolver.js'
import { normalizeEndpointUrl } from '../store/remote-store.js'
import { STORED_PRIVATE_REASON } from '../visibility.js'
import {
  credentialKey,
  outboxDataOf,
  outboxEntryOf,
  retireEntryOf,
  type OutboxFlushState,
} from './types.js'

const TTL_MS = 7 * 24 * 60 * 60 * 1000

export type RouteDecision =
  | { storeEntry: StoreEntry }
  | { skip: 'failed' | 'skipped'; warning?: string }

export function heldBack(state: OutboxFlushState, outbox: QueuedWrite, { token: currentToken, url }: StoreEntry): boolean {
  if (state.force || addressCorrected(outbox, url)) return false
  const kind = recordedFailureKind(outbox)
  if (kind === undefined) return false
  if (FAILURE_POLICY[kind].reason_code === 'auth_rejected' &&
    credentialChanged(outbox.last_token_fp, currentToken ? tokenHealthKey(currentToken) : undefined)) return false
  const verdict = classifyOutboxFailure({
    last_status: outbox.last_status, last_failure: outbox.last_failure, write_failures: outbox.write_failures,
    last_error: outbox.last_error,
  })
  const retryAt = verdict.state === 'needs_action' ? state.plur._needsActionRetryAt(outbox)
    : FAILURE_POLICY[kind].perWrite ? Date.parse(outbox.last_attempt) + perWriteBackoffMs(outbox.write_failures ?? 0) : undefined
  return retryAt !== undefined && retryAt > state.now.getTime()
}

export function warnIfOld(state: OutboxFlushState, engram: Engram, outbox: QueuedWrite): void {
  const ageMs = state.now.getTime() - new Date(outbox.queued_at).getTime()
  if (ageMs > TTL_MS) {
    state.expired_warnings.push(
      `${engram.id} queued ${outbox.queued_at} (${Math.floor(ageMs / 86400000)}d ago) — consider manual resolution`,
    )
  }
}

/** A queued row whose scope no longer matches its target is held, never delivered to another store. */
export function routeFor(state: OutboxFlushState, engram: Engram, outbox: QueuedWrite): RouteDecision {
  const { plur } = state
  const stays = staysHere(engram)
  if (stays?.why === 'readers') {
    return { skip: 'failed', warning: `${engram.id}: NOT pushed — ${READERS_STAY_REASON}. It stays on this machine; \`plur forget ${engram.id}\` drops it.` }
  }
  if (stays) {
    return {
      skip: 'failed',
      warning: `${engram.id}: NOT pushed — ${STORED_PRIVATE_REASON}. It stays on this machine, still queued; `
        + `\`plur outbox --flush --include-private\` sends every queued memory marked private, `
        + `\`plur forget ${engram.id}\` drops it.`,
    }
  }
  if (engram.scope !== outbox.target_scope) {
    return {
      skip: 'failed',
      warning: `${engram.id}: NOT pushed — its scope is now "${engram.scope}" but it was queued for `
        + `"${outbox.target_scope}". Rescope it (to "${outbox.target_scope}" to deliver, or to a local `
        + `scope to cancel the delivery).`,
    }
  }
  // A queued save whose scope two servers now claim is held, never pushed to whichever is listed first.
  const target = resolveScopeTarget(outbox.target_scope, plur.config.stores ?? [])
  if (target.kind === 'local' && target.entry?.path) {
    return { skip: 'failed', warning: `${engram.id}: NOT pushed — scope "${outbox.target_scope}" now belongs to a local path store; the save stays queued. Rescope or forget it explicitly.` }
  }
  if (target.kind === 'conflict') {
    return {
      skip: 'failed',
      warning: `${engram.id}: NOT pushed — scope "${outbox.target_scope}" is claimed by two servers `
        + `(${target.servers.join(', ')}). Remove it from one of them in config.yaml; the save stays queued.`,
    }
  }
  // Outbox entries never store a token; the driver is resolved from current config at flush time.
  const storeEntry = plur._writableStoreFor(outbox.target_scope)
  if (!storeEntry) {
    return { skip: 'failed', warning: `${engram.id}: no matching remote store for scope ${outbox.target_scope}` }
  }
  if (outbox.store_changed && !sameServerCorrected(outbox.target_url, storeEntry.url!)) {
    return { skip: 'failed', warning: `${engram.id}: NOT pushed — it was queued for another server than the one "${outbox.target_scope}" now belongs to` }
  }
  if (!state.force && !state.upload && plur._withholdsServer(storeEntry.url!)) {
    return { skip: 'skipped', warning: `${storeEntry.url}: skipped — this folder is not one its server is contacted from (it does not list this repository, or the folder's .plur.yaml is not trusted). Queued engrams stay queued; \`plur outbox --flush\` sends them now.` }
  }
  const healthPath = plur.remoteHealthStatePath()
  if (state.rateLimited.has(credentialKey(storeEntry))) return { skip: 'skipped' }
  const cooldown = isHostInCooldown(storeEntry.url!, Date.now(), healthPath, storeEntry.token)
  if (cooldown.inCooldown) {
    if (state.cooldownSkippedHosts.has(normalizeEndpointUrl(storeEntry.url!))) return { skip: 'skipped' }
    state.cooldownSkippedHosts.add(normalizeEndpointUrl(storeEntry.url!))
    const secs = Math.max(1, Math.ceil(((cooldown.until ?? 0) - Date.now()) / 1000))
    return {
      skip: 'skipped',
      warning: `${storeEntry.url}: skipped — ${cooldown.reason === 'rate_limit' ? 'rate-limited' : 'circuit breaker open'}, `
        + `retrying in ~${secs}s. Queued engrams stay queued.`,
    }
  }
  return { storeEntry }
}

export function holdBack(state: OutboxFlushState, r: { skip: 'failed' | 'skipped'; warning?: string }): void {
  if (r.warning) state.expired_warnings.push(r.warning)
  if (r.skip === 'failed') state.failed++
  else state.skipped++
}

export function retireStoreFor(state: OutboxFlushState, entry: Removal): StoreEntry | undefined {
  return (state.plur.config.stores ?? []).find(
    s => s.url && s.scope === entry.target_scope && sameServerCorrected(entry.target_url, s.url),
  )
}

export async function selectFlushCandidates(
  state: OutboxFlushState,
): Promise<{ pending: Engram[]; retiring: Engram[] }> {
  const { plur, claimed, upload } = state
  state.engrams = await plur._primaryStore.load()
  if (plur._queuedStore?.hasLegacyQueue) {
    await plur._withStoreLock(plur.paths.engrams, () => plur._moveLegacyQueue())
    state.rowsSeen.stamp = plur._engramsFileStamp()
    state.engrams = await plur._primaryStore.load()
  }

  const withdrawn = (e: Engram): boolean => {
    const ob = outboxEntryOf(e)
    return stillQueued(e) && staysHere(e) !== null && !!ob && hasOpenSends(ob)
  }
  const moves = readMoves(plur.paths.root)
  if (state.engrams.some(withdrawn) || hasWithdrawnMove(moves, state.engrams)) {
    await plur._withStoreLock(plur.paths.engrams, async () => {
      const corpus = await plur._primaryStore.load()
      const at = plur._now().toISOString()
      const changed = corpus.filter(e => {
        const sd = outboxDataOf(e)
        return (withdrawn(e) && !!sd && withdrawHeld(sd, at)) || hasWithdrawnMove(moves, [e])
      })
      await plur._updateEngrams(corpus, changed)
    }, { retryIfLost: true })
    state.rowsSeen.stamp = plur._engramsFileStamp()
    state.engrams = await plur._primaryStore.load()
  }
  noteRows(state.rowsSeen, state.engrams)
  state.now = new Date()

  const free = (e: Engram) => !plur._outboxInFlight.has(e.id)
  // The flush never pushes a retired memory, even when its outbox marker is still present.
  const pending: Engram[] = state.engrams.filter(e => {
    if (upload && !upload.ids.has(e.id)) return false
    if (!stillQueued(e) || !free(e)) return false
    if (retireEntryOf(e)) return true
    const outbox = outboxEntryOf(e)!
    const route = routeFor(state, e, outbox)
    if ('storeEntry' in route) {
      if (!heldBack(state, outbox, route.storeEntry)) return true
      state.held++
      return false
    }
    warnIfOld(state, e, outbox)
    holdBack(state, route)
    return false
  })
  for (const e of pending) { plur._outboxInFlight.add(e.id); claimed.add(e.id) }

  const pendingClaimed = new Set(pending.map(e => e.id))
  const retiring: Engram[] = state.engrams.filter(e => {
    if (upload && !upload.ids.has(e.id)) return false
    const entry = retireEntryOf(e)
    if (!entry || !(pendingClaimed.has(e.id) || free(e))) return false
    if (retireStoreFor(state, entry)) return true
    state.expired_warnings.push(
      `${e.id}: remote copy ${entry.server_id} is queued for retirement on "${entry.target_scope}", `
      + `but no store with that url and scope is configured — still queued.`,
    )
    state.failed++
    return false
  })
  for (const e of retiring) { plur._outboxInFlight.add(e.id); claimed.add(e.id) }

  return { pending, retiring }
}
