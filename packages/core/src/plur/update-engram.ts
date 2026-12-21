/**
 * Engram update admission, local/remote mutation routing, and outbox queue
 * reconciliation extracted from `plur/feedback-pin.ts`.
 */
import { randomUUID } from 'crypto'
import { parseNamespacedId, storePrefix } from '../engrams.js'
import { ExtensionRefusedError } from '../extensions/report.js'
import type { Plur } from '../index.js'
import { isRemoteOnlyQueued } from '../remote-only-rows.js'
import {
  cloneInternalMeta,
  internalMetaOf,
  setInternalMeta,
  storeScopeOf,
  type InternalStructuredData,
} from '../internal-meta.js'
import { isLockedMemoryError, isOwnerLocked, lockedForgetError, meaningChange } from '../locked.js'
import { logger } from '../logger.js'
import { staysHere } from '../may-leave.js'
import { reviseWrite, withdrawHeld, withdrawSent } from '../outbox-write.js'
import {
  asPinRequested,
  buildPinRequest,
  isPinEscalation,
  isPinTransition,
  PinDeniedError,
  pinEscalationDenied,
  type PinActor,
} from '../pin-policy.js'
import { hasRestrictedReaders, READERS_STAY_REASON } from '../readers.js'
import type { StoreEntry } from '../schemas/config.js'
import type { Engram } from '../schemas/engram.js'
import { isLocalOnlyScope } from '../scope-target.js'
import { isScopeWithin } from '../scope-util.js'
import { computeRecordHashV1 } from '../session-manifest.js'
import { resolveScopeTarget, ScopeConflictError } from '../store-resolver.js'
import { isFileStoreRow, PrivateEngramNotSentError } from '../store/remote-store.js'
import { FORGOTTEN_TEXT } from '../withheld-text.js'
import { refusalError, WriteRefusedError, type WriteAdmission } from '../write-gate.js'
import { heldBy, isRemoval, updateOperation, type WritePass } from './write-pass.js'

/** What a remote push carries (minus scope and key); volatile local state is left out so a no-op update keeps its key. */
export function pushedContentSignature(engram: Engram): string {
  const legacy = engram as Engram & { valid_from?: unknown; valid_until?: unknown; supersedes?: unknown }
  const sd = internalMetaOf(engram)
  return JSON.stringify([
    engram.statement, engram.domain, engram.type, engram.tags, engram.pinned, engram.rationale, engram.commitment,
    engram.temporal, legacy.valid_from, legacy.valid_until, engram.relations?.supersedes, legacy.supersedes,
    engram.locked_reason, engram.source, engram.provenance, engram.measured_under, engram.verticals,
    engram.epistemic, engram.reconsider_when, engram.knowledge_anchors,
    engram.dual_coding, engram.attribution, engram.claim_class, sd?.['_scopeSource'],
  ])
}

export function admitEngramUpdate(plur: Plur, updated: Engram, stored: Engram): Engram {
  const before = stored as unknown as Record<string, unknown>
  const textChanged = updated.statement !== stored.statement
  const fields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(updated as unknown as Record<string, unknown>)) {
    if (key === 'statement' || value == null) continue
    if (JSON.stringify(value) !== JSON.stringify(before[key])) fields[key] = value
  }
  if (!textChanged && Object.keys(fields).length === 0 && updated.visibility === stored.visibility) return updated
  const admitted = plur._admitWrite({
    operation: 'update',
    caller: 'plur.updateEngram',
    ...(textChanged ? { statement: updated.statement } : {}),
    fields,
    ...(updated.visibility !== stored.visibility ? { visibility: updated.visibility } : {}),
  })
  if (admitted.changes.length === 0) return updated
  return { ...updated, ...admitted.fields, ...(textChanged ? { statement: admitted.statement! } : {}) } as Engram
}

async function probeScopeMoveTwinBeforeLock(plur: Plur, updated: Engram): Promise<boolean> {
  if (!plur._hasUrlStore() || typeof updated.scope !== 'string' || !plur._isRemoteBackedScope(updated.scope)) {
    return false
  }
  const pre = (await plur._loadTargeted([updated.id])).find(e => e.id === updated.id)
  if (!pre || !plur._isScopeMoveIntoRemote(pre.scope, updated.scope)) return false
  const probes = await plur._probeIdCollisions(updated.id)
  const present = probes.find(p => p.outcome === 'present')
  const unknown = probes.find(p => p.outcome !== 'absent' && p.outcome !== 'present')
  const twin = present
    ? `remote scope "${present.scope}" holds an engram with this id`
    : unknown
      ? `remote scope "${unknown.scope}" could not be checked for an engram with this id `
        + `(${unknown.outcome === 'auth_rejected' ? 'it rejected the token' : 'it could not be reached'}: ${unknown.detail ?? 'no answer'})`
      : plur._idSeenRemotely(updated.id)
  if (twin) throw plur._scopeMoveRefusal(updated, pre.scope, twin)
  return true
}

async function updatePrimaryRow(
  plur: Plur,
  updated: Engram,
  options: { actor?: PinActor; ownerConfirmed?: boolean } | undefined,
  scopeMoveChecked: boolean,
  pass: WritePass | null,
): Promise<Engram | null> {
  return plur._mutatePrimaryRow(updated.id, async ({ engram: existing }) => {
    const recordBefore = `${existing.status ?? 'active'}:${computeRecordHashV1(existing)}`
    const storedSd = internalMetaOf(existing)
    if (storedSd?._outbox && existing.status !== 'retired'
      && typeof updated.scope === 'string' && updated.scope !== existing.scope) {
      const canonical = plur._canonicalPersonalScope(updated.scope)
      if (canonical !== updated.scope) updated = { ...updated, scope: canonical }
    }
    if (!scopeMoveChecked && plur._isScopeMoveIntoRemote(existing.scope, updated.scope)) {
      const unchecked = (plur.config.stores ?? []).find(e => !!e.url
        && plur._remoteCacheAnswer(e, plur._stripRemotePrefix(updated.id, e.scope)) !== 'absent')
      const twin = plur._cachedTwinEvidence(updated.id)
        ?? (unchecked ? `remote scope "${unchecked.scope ?? unchecked.url}" could not be checked for an engram with this id` : null)
      if (twin) throw plur._scopeMoveRefusal(updated, existing.scope, twin)
    }
    updated = plur._admitUpdate(updated, existing)
    if (options?.ownerConfirmed !== true) {
      const change = isOwnerLocked(existing) ? meaningChange(existing, updated) : null
      if (change) throw lockedForgetError(updated.id, `changing its ${change}`, plur.paths.root)
      const had = existing.relations?.supersedes ?? []
      const replaces = (updated.relations?.supersedes ?? []).filter(id => !had.includes(id))
      if (replaces.length > 0) plur._refuseLockedSupersede(replaces, await plur._loadTargeted(replaces), options)
    }
    const demote = plur._guardExplicitUpdate(updated.statement, updated.scope, false, plur._engramContextFields(updated))
    let toWrite = { ...(demote ? { ...updated, ...demote } : updated), updated_at: plur._now().toISOString() }
    if (isPinEscalation(existing, toWrite)) {
      const decision = plur._pinDecisionFor(options?.actor)
      if (decision !== 'allow') throw pinEscalationDenied(toWrite.id, 'update', decision)
    }
    if (isPinTransition(existing, toWrite)) {
      const decision = plur._pinDecisionFor(options?.actor)
      if (decision === 'deny') throw new PinDeniedError(toWrite.id, 'update')
      if (decision === 'request') {
        toWrite = asPinRequested(toWrite, buildPinRequest(options?.actor ?? plur._defaultActor, 'update', {
          tier: toWrite.pinned_tier,
          priority: toWrite.pinned_priority,
          requested_at: plur._now().toISOString(),
        }))
      }
    }
    await plur._assertHardTierFits(toWrite)
    const retiresNow = isRemoval(existing, toWrite)
    if (heldBy(toWrite) && toWrite.commitment !== 'draft') {
      const { _held: _removed, ...rest } = cloneInternalMeta(toWrite)
      toWrite = { ...toWrite, structured_data: rest }
    }
    const operation = updateOperation(existing, toWrite)
    if (pass && !retiresNow) {
      toWrite = await pass.ask(operation, toWrite, {
        hold: !internalMetaOf(toWrite)?._outbox && !storedSd?._outbox && !isOwnerLocked(existing),
      }) as typeof toWrite
    }
    plur._reconcileQueuedScope(existing, toWrite)
    return {
      write: true,
      replacement: toWrite,
      result: toWrite,
      afterWrite: () => {
        if (retiresNow) {
          try {
            plur._appendHistory({ event: 'engram_retired', engram_id: toWrite.id, timestamp: toWrite.updated_at, data: { reason: null, via: 'update' } })
          } catch { /* history is an audit trail, never a gate on the write */ }
        } else if (`${toWrite.status ?? 'active'}:${computeRecordHashV1(toWrite)}` !== recordBefore) {
          try {
            plur._appendHistory({ event: 'engram_updated', engram_id: toWrite.id, timestamp: toWrite.updated_at, data: { via: 'update' } })
          } catch { /* history is an audit trail, never a gate on the write */ }
        }
        pass?.committed(retiresNow ? 'forget' : operation, toWrite)
      },
    }
  })
}

function selectRemoteUpdateStores(plur: Plur, updated: Engram): StoreEntry[] | null {
  // A remote update is awaited and reported; a failure never reads as success.
  const writableRemotes = (plur.config.stores ?? []).filter(e => !!e.url && e.readonly !== true &&
    (!plur._remoteOnly || plur._isDeliverableTeamScope(e.scope)))
  let namedBy = writableRemotes.filter(e => plur._stripRemotePrefix(updated.id, e.scope) !== updated.id)
  if (namedBy.length > 1) {
    const stamp = storeScopeOf(updated)
    const byStamp = stamp ? namedBy.filter(e => e.scope === stamp) : []
    const byScope = typeof updated.scope === 'string' ? namedBy.filter(e => isScopeWithin(updated.scope, e.scope)) : []
    if (byStamp.length > 0) namedBy = byStamp
    else if (byScope.length > 0) namedBy = byScope
  }
  const ns = parseNamespacedId(updated.id, true)
  if (namedBy.length === 0 && ns
    && (plur.config.stores ?? []).some(e => typeof e.scope === 'string' && storePrefix(e.scope) === ns.prefix)) {
    return null
  }
  if (namedBy.length > 0 || !plur._activeBinding()) {
    return namedBy.length > 0 ? namedBy : writableRemotes
  }
  const target = typeof updated.scope === 'string' ? resolveScopeTarget(updated.scope, plur.config.stores ?? []) : null
  const named = target && target.kind === 'remote' && target.writable ? target.entry : undefined
  return named ? writableRemotes.filter(e => e.url === named.url && e.scope === named.scope) : []
}

async function patchRemoteEngram(
  plur: Plur,
  updated: Engram,
  options: { actor?: PinActor; ownerConfirmed?: boolean } | undefined,
  pass: WritePass | null,
): Promise<Engram | null> {
  // In a remote-only folder, a bare-id update is sent only to the row's own store, never another team server.
  const walk = selectRemoteUpdateStores(plur, updated)
  if (walk === null) return null
  if (walk.length > 0 && hasRestrictedReaders(updated)) {
    throw new Error(`Cannot update ${updated.id} on a team server: ${READERS_STAY_REASON}.`)
  }
  const remoteGate: WriteAdmission | null = walk.length > 0
    ? plur.admitWrite({ operation: 'update', caller: 'plur.updateEngram', statement: updated.statement, fields: plur._engramContextFields(updated) })
    : null
  if (remoteGate && !remoteGate.ok && remoteGate.code !== 'too_long') throw refusalError(remoteGate)
  if (remoteGate?.ok && remoteGate.statement !== updated.statement) updated = { ...updated, statement: remoteGate.statement! }
  if (isFileStoreRow(updated, plur.config.stores ?? [])) return null

  let asked = false
  for (const entry of walk) {
    plur._guardExplicitUpdate(updated.statement, entry.scope, true, plur._engramContextFields(updated))
    const handle = plur._openRemoteTarget(entry, updated.id)
    const { driver, serverId, isNamespaced } = handle
    if ((await handle.checkRowAccess('update')) !== 'ok') continue
    if (remoteGate && !remoteGate.ok) {
      // An over-limit remote update only passes if the server already holds that exact text; otherwise it is refused.
      const held = await handle.getRow()
      if (!held || held.statement !== updated.statement) throw refusalError(remoteGate)
    }
    if (plur._activeBinding() && !(await handle.isTeamOwned())) continue
    try {
      if (updated.pinned === true && plur._pinDecisionFor(options?.actor) !== 'allow') {
        const prior = await handle.getRow()
        if (!prior || prior.pinned !== true) throw plur._remotePinRefusal(updated.id, 'update')
      }
      const previous = (updated.status === 'retired' || isOwnerLocked(updated)) ? await handle.getRow() : undefined
      if (options?.ownerConfirmed !== true && previous && isOwnerLocked(previous)
        && (updated.status === 'retired' || updated.statement !== previous.statement)) {
        throw lockedForgetError(updated.id, updated.status === 'retired' ? 'retiring it' : 'changing its statement', plur.paths.root, entry.scope)
      }
      let sendsText = true
      if (staysHere(updated)) {
        // An over-limit remote update only passes if the server already holds that exact text; otherwise it is refused.
      const held = await handle.getRow()
        if (!held) continue
        if (held.statement !== updated.statement) throw new PrivateEngramNotSentError(updated.id)
        sendsText = false
      }
      if (handle.hasFetchedRow()) {
        const fetched = await handle.getRow()
        if (fetched && !plur._rowInStore(fetched, entry)) continue
      }
      if (pass && !asked && updated.status !== 'retired') await pass.ask('update', updated, { hold: false })
      asked = true
      const patched = await driver.patch(serverId, {
        pinned: updated.pinned,
        status: updated.status,
        ...(sendsText ? {
          statement: updated.statement,
          ...(updated.verticals !== undefined ? { verticals: updated.verticals } : {}),
          ...(updated.epistemic !== undefined ? { epistemic: updated.epistemic } : {}),
          ...(updated.reconsider_when !== undefined ? { reconsider_when: updated.reconsider_when } : {}),
          ...(updated.measured_under !== undefined ? { measured_under: updated.measured_under } : {}),
        } : {}),
      }, updated)
      if (patched) {
        if (updated.status === 'retired' && previous?.status !== 'retired') {
          try {
            plur._appendHistory({
              event: 'engram_retired',
              engram_id: updated.id,
              timestamp: plur._now().toISOString(),
              data: {
                reason: null, via: 'update', routed_to: 'remote', scope: entry.scope,
                ...(previous ? {} : { previous_status_unknown: true }),
              },
            })
          } catch { /* history is an audit trail, never a gate on the write */ }
        }
        pass?.committed(updated.status === 'retired' ? 'forget' : 'update', patched)
        return patched
      }
    } catch (err) {
      if (isNamespaced || err instanceof PinDeniedError || err instanceof WriteRefusedError || err instanceof PrivateEngramNotSentError || isLockedMemoryError(err) || err instanceof ExtensionRefusedError) throw err
      continue
    }
  }
  return null
}

/**
 * Update an existing engram locally or on a remote store, returning the written row.
 * A restricted caller's new pin is refused fail-closed, and a pin refusal is never "try the next store".
 */
export async function updateEngramReturning(
  plur: Plur,
  updated: Engram,
  options?: { actor?: PinActor; ownerConfirmed?: boolean },
): Promise<Engram | null> {
  plur._assertWritable()
  if (updated.statement === FORGOTTEN_TEXT) {
    throw new Error(`${updated.id} is forgotten: this is the record a lookup gives of it, without its text, and it cannot be saved.`)
  }
  await plur._remoteOnlyRefuseLocalRow(updated.id, 'Updating')
  plur.reloadConfigIfChanged()
  if (parseNamespacedId(updated.id, true)) {
    const resolved = await plur._resolveNamespacedId(updated.id, 'update')
    if (resolved !== updated.id) updated = { ...updated, id: resolved }
  }
  // Live collision probe for a scope move runs before the store lock is taken, never while holding it.
  const scopeMoveChecked = await probeScopeMoveTwinBeforeLock(plur, updated)
  const pass = await plur._writePass({ actor: options?.actor })

  const localResult = await updatePrimaryRow(plur, updated, options, scopeMoveChecked, pass)
  if (localResult) {
    if (localResult.status === 'retired' && !plur._remoteOnly) {
      for (const m of await plur._dropForgottenText(localResult)) logger.warning(`[plur] update: ${m}`)
    }
    return localResult
  }
  return patchRemoteEngram(plur, updated, options, pass)
}

/**
 * Reconcile outbox/review/retirement bookkeeping on `toWrite` against `stored`.
 * A save queued from a remote-only folder is never turned into a local row by a scope change; such an update is refused.
 */
export function reconcileQueuedScope(plur: Plur, stored: Engram, toWrite: Engram): void {
  const storedSd = internalMetaOf(stored)
  const sd: InternalStructuredData = cloneInternalMeta(toWrite)
  let changed = false
  if (storedSd && '_retireRemote' in storedSd) { sd._retireRemote = storedSd._retireRemote; changed = true }
  else if ('_retireRemote' in sd) { delete sd._retireRemote; changed = true }

  const pending = storedSd?._outbox
  if (pending) { if (sd._outbox !== pending) { sd._outbox = pending; changed = true } }
  else if ('_outbox' in sd) { delete sd._outbox; changed = true }
  if (storedSd?._queuedElsewhere !== sd._queuedElsewhere) {
    if (storedSd?._queuedElsewhere) sd._queuedElsewhere = storedSd._queuedElsewhere
    else delete sd._queuedElsewhere
    changed = true
  }

  if (pending && isRemoteOnlyQueued(stored) && toWrite.status !== 'active') throw plur._queuedStaysRemote(stored)
  if (pending && isRemoteOnlyQueued(stored) && toWrite.scope !== stored.scope) throw plur._queuedStaysRemote(stored)
  if (pending && isRemoteOnlyQueued(stored) && toWrite.scope === stored.scope) {
    sd._outbox = pending
    changed = true
  }

  if (pending && stored.status !== 'retired' && toWrite.scope !== stored.scope) {
    changed = true
    const stores = plur.config.stores ?? []
    const newScope = toWrite.scope
    // A queued update goes to the single store the resolver names, never a parent-scope server; dual-claimed scopes are refused.
    const target = resolveScopeTarget(newScope, stores)
    if (target.kind === 'conflict') throw new ScopeConflictError(newScope, target.servers)
    const writable = target.kind === 'remote' && target.writable ? target.entry : undefined
    if (isRemoteOnlyQueued(stored) && (!writable || !plur._isDeliverableTeamScope(newScope))) throw plur._queuedStaysRemote(stored)
    const personalLocal = target.kind === 'local' && !!target.entry && newScope.toLowerCase().startsWith('user:')
    if (personalLocal) {
      delete sd._outbox
      logger.warning(`[plur] update of ${stored.id} moved it to "${newScope}", which a local store holds, and cancelled its pending delivery to ${pending.target_url ?? '?'} (scope "${pending.target_scope ?? stored.scope}").`)
    } else if (isLocalOnlyScope(newScope, stores)) {
      delete sd._outbox
      logger.warning(`[plur] update of ${stored.id} moved it to "${newScope}" and cancelled its pending delivery to ${pending.target_url ?? '?'} (scope "${pending.target_scope ?? stored.scope}") — like rescope.`)
    } else if (writable) {
      sd._outbox = { ...pending, target_url: writable.url!, target_scope: newScope, attempt_count: 0, last_error: '' }
    } else {
      delete sd._outbox
      logger.warning(`[plur] update of ${stored.id} moved it to "${newScope}", which has no writable remote store — its pending delivery to ${pending.target_url ?? '?'} (scope "${pending.target_scope ?? stored.scope}") was CANCELLED. Rescope it to a store scope to deliver it.`)
    }
  }

  const moved = toWrite.scope !== stored.scope
  if (pending && stored.status !== 'retired' && sd._outbox
    && (moved || pushedContentSignature(stored) !== pushedContentSignature(toWrite))) {
    sd._outbox = reviseWrite(moved ? sd._outbox : pending, moved)
    changed = true
  }

  const awaits = storedSd?._awaitsReview
  if (awaits !== undefined || '_awaitsReview' in sd) {
    delete sd._awaitsReview
    changed = true
    const stays = awaits && toWrite.status === 'active' && toWrite.scope === awaits.scope && !staysHere(toWrite)
    if (stays && toWrite.commitment === 'draft') sd._awaitsReview = awaits
    const entry = stays && toWrite.commitment !== 'draft' ? plur._remoteWriteEntry(toWrite.scope) : undefined
    if (entry) {
      sd._outbox = { target_url: entry.url!, target_scope: toWrite.scope, queued_at: plur._now().toISOString(), last_attempt: '', attempt_count: 0, last_error: '', idempotency_key: randomUUID() }
    }
  }

  if (pending && (toWrite.status === 'retired' || !sd._outbox || moved) && withdrawSent(sd, pending, plur._now().toISOString())) changed = true
  if (pending && sd._outbox && staysHere(toWrite) && withdrawHeld(sd, plur._now().toISOString())) changed = true
  if (changed) setInternalMeta(toWrite, sd)
}
