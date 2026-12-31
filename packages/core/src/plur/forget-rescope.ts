import { randomUUID } from 'crypto'
import { computeContentHash, legacyContentHash, sameContent } from '../content-hash.js'
import { parseNamespacedId } from '../engrams.js'
import { ExtensionRefusedError } from '../extensions/report.js'
import type { Plur } from '../index.js'
import { isRemoteOnlyQueued } from '../remote-only-rows.js'
import {
  cloneInternalMeta,
  internalMetaOf,
  isFromRemoteStore,
  serverIdOf,
  setInternalMeta,
  writeCountOf,
  type InternalStructuredData,
} from '../internal-meta.js'
import { isOwnerLocked, lockedForgetError, lockedMemoryError } from '../locked.js'
import { logger } from '../logger.js'
import { staysHere } from '../may-leave.js'
import { forgetMove, readMoves, removeSent, touchMoves, type MoveSend } from '../move-record.js'
import { classifyOutboxFailure } from '../outbox-health.js'
import { withdrawSent, withoutContent } from '../outbox-write.js'
import { hasRestrictedReaders } from '../readers.js'
import {
  copyPending,
  finishRescopeBatch,
  recordRescopeMoves,
  rescopeOne,
  resolveRescopeRoute,
  retireRescopedSource,
  rewriteScopeInPlace,
  type MovedInBatch,
  type RescopeStep,
} from '../rescope/move.js'
import type { StoreEntry } from '../schemas/config.js'
import type { Engram } from '../schemas/engram.js'
import { SCOPE_MATCH_THRESHOLD, decideAutoRoute, rankScopes } from '../scope-routing.js'
import { scopeLockMoveRefusal } from '../scope-lock.js'
import { isSharedScope } from '../scope-util.js'
import { normalizeEndpointUrl, type RemoteStore } from '../store/remote-store.js'
import type { UploadLocalResult } from '../types.js'
import { unsentContent } from '../unsent-content.js'
import { isStoredPrivate } from '../visibility.js'
import { type StoreOption } from './feedback-pin.js'
import type {
  MutationOutcome,
  RescopeApplyResult,
  RescopeOptions,
  RescopePlan,
  RescopePlanItem,
  RescopeResult,
  UploadCandidate,
} from './types.js'
import { heldBy, type WritePass } from './write-pass.js'

export type { RescopeStep, MovedInBatch } from '../rescope/move.js'

export interface ForgetOptions extends StoreOption {
  /** Recorded in the history and on the memory. */
  reason?: string
  /** Retire it now, however often it was saved. */
  force?: boolean
  /** The owner confirmed it, which a locked memory needs. */
  ownerConfirmed?: boolean
}

export interface ForgetRescopeMethods {
  /**
   * Retire an engram (`force: true` bypasses `write_count` reference counting).
   * Owner-locked memories are refused (`LockedMemoryError`) unless `ownerConfirmed: true`.
   */
  forget(id: string, options?: ForgetOptions): Promise<MutationOutcome>
  /** @deprecated Give the reason and the store in the options: `{ reason, store }`. */
  forget(id: string, reason?: string, options?: ForgetOptions): Promise<MutationOutcome>

  /** Active primary-store rows eligible for explicit upload (`uploadLocal` sends `private` rows only with `includePrivate`). */
  listUploadCandidates(authorizedScopes: string[]): Promise<UploadCandidate[]>

  /** Queue selected primary rows through the guarded outbox path (`private` rows skip unless `includePrivate: true`). */
  uploadLocal(ids: string[], opts?: { dryRun?: boolean; includePrivate?: boolean }): Promise<{ results: UploadLocalResult[] }>

  /**
   * Move engram(s) to `targetScope` (local rewrite in place, or direct remote push with no outbox fallback).
   * `dry_run` mutates nothing; shared/remote targets re-scan full content and refuse hits (never demote).
   */
  rescope(idOrIds: string | string[], targetScope: string, options?: RescopeOptions): Promise<{ results: RescopeResult[]; success: boolean }>

  /** @internal */
  _recordMoves(ids: string[], target: string, url: string, opts: { keepLocal: boolean; includePrivate: boolean }): Promise<Map<string, MoveSend & { again?: boolean; unsettled?: boolean }>>

  /** @internal */
  _rescopeOne(id: string, target: string, route: 'remote' | 'local', remoteDriver: RemoteStore | null, opts: { dryRun: boolean; keepLocal: boolean; includePrivate: boolean; ownerConfirmed: boolean }, moved: MovedInBatch[], send?: MoveSend): Promise<RescopeResult | RescopeStep>

  /** @internal */
  _finishRescope(pending: Array<RescopeResult | RescopeStep>): Promise<{ results: RescopeResult[]; success: boolean }>

  /** @internal */
  _retireRescopedSource(id: string, toScope: string, newId: string, result: (error?: Error) => RescopeResult, content: string): RescopeStep

  /** @internal */
  _rescopeRoute(target: string): { route: 'remote'; remoteDriver: RemoteStore } | { route: 'local'; remoteDriver: null }

  /** Propose target scopes for active `global` primary-store engrams using the deterministic router (read-only). */
  planRescope(): Promise<RescopePlan>

  /** Apply a local rescope plan as one undoable journalled change (remote targets and invalid items are refused per item). */
  applyRescopePlan(plan: RescopePlan, options?: { limit?: number }): Promise<RescopeApplyResult>

  /** @internal */
  _forget(id: string, reason: string | undefined, options: { force?: boolean; scope?: string; ownerConfirmed?: boolean } | undefined, told?: (operation: 'forget' | 'update', row: Engram) => void): Promise<MutationOutcome>
}

/** One forget of `engram`: one save fewer, or with `force` none left. At none it is retired, in place. */
function countForget(engram: Engram, force: boolean | undefined, reason: string | undefined, now: Date): { before: number; after: number } {
  const before = writeCountOf(engram)
  const after = force ? 0 : Math.max(0, before - 1)
  engram.write_count = after
  if (after === 0) {
    engram.status = 'retired'
    engram.updated_at = now.toISOString()
    if (reason && !engram.rationale) engram.rationale = `Retired: ${reason}`
    if (engram.structured_data && 'pack_tombstone' in engram.structured_data) {
      const rest = { ...engram.structured_data }
      delete rest.pack_tombstone
      engram.structured_data = Object.keys(rest).length > 0 ? rest : undefined
    }
  }
  return { before, after }
}

async function forgetInterruptedMove(
  plur: Plur,
  id: string,
  reason: string | undefined,
  options: { scope?: string } | undefined,
): Promise<boolean> {
  if (plur._remoteOnly || !readMoves(plur.paths.root)[id] || (options?.scope && plur._isRemoteBackedScope(options.scope))) {
    return false
  }
  return plur._withStoreLock(plur.paths.engrams, async () => {
    const corpus = await plur._primaryStore.load()
    const sends = readMoves(plur.paths.root)[id] ?? []
    if (sends.length === 0 || corpus.some(e => e.id === id)) return false
    const now = plur._now().toISOString()
    const row = { ...plur._buildEngramShape('(moved, then forgotten)', sends[0].from, undefined, now), id, status: 'retired' } as Engram
    setInternalMeta(row, undefined)
    removeSent(row, sends, now)
    await plur._appendEngram(corpus, row)
    forgetMove(plur.paths.root, id, sends.map(m => m.key))
    plur._appendHistory({ event: 'engram_retired', engram_id: id, timestamp: now, data: { reason: reason ?? null, routed_to: 'interrupted-move' } })
    return true
  })
}

async function forgetQueuedRemoteOnly(
  plur: Plur,
  id: string,
  options: { scope?: string } | undefined,
  refuseLocked: (row: unknown) => void,
  told?: (operation: 'forget' | 'update', row: Engram) => void,
): Promise<boolean> {
  const queued = (await plur._basePrimaryStore.loadCached()).find(e => e.id === id)
  const localForget = !options?.scope || !plur._isRemoteBackedScope(options.scope) || options.scope === queued?.scope
  if (queued && isRemoteOnlyQueued(queued) && localForget) {
    await plur._withStoreLock(plur.paths.engrams, async () => {
      const fresh = await plur._basePrimaryStore.load()
      const gone = fresh.find(e => e.id === id)
      refuseLocked(gone)
      if (!gone) return
      const goneSd = internalMetaOf(gone)
      const sd: InternalStructuredData = { ...(goneSd?._retireRemote ? { _retireRemote: goneSd._retireRemote } : {}) }
      if (goneSd?._outbox) withdrawSent(sd, goneSd._outbox, plur._now().toISOString())
      const kept = fresh.flatMap(e => e.id !== id ? [e] : !sd._retireRemote ? [] : [withoutContent({ ...e, structured_data: sd }, '(forgotten)')])
      await plur._basePrimaryStore.save(kept, { allowShrink: true })
      await plur._syncIndex()
      told?.('forget', gone)
    })
    plur._appendHistory({
      event: 'engram_retired', engram_id: id, timestamp: plur._now().toISOString(),
      data: { deleted_queued_remote_only: true },
    })
    return true
  }
  await plur._remoteOnlyRefuseLocalRow(id, 'Forgetting', options?.scope)
  return false
}

async function forgetExplicitRemote(
  plur: Plur,
  entry: StoreEntry,
  targetScope: string,
  id: string,
  reason: string | undefined,
  refuseLocked: (row: unknown) => void,
  told?: (operation: 'forget' | 'update', row: Engram) => void,
): Promise<void> {
  if (entry.readonly === true) throw new Error('Cannot retire engram from readonly store')
  const handle = plur._openRemoteTarget(entry, id, { explicitScope: true })
  const remoteEngram = await handle.getRow()
  if (!remoteEngram) {
    // The forget walk never claims an unanswered store holds no such memory.
    const ownership = typeof handle.driver.probeById === 'function' ? await handle.probeOwnership() : 'absent'
    if (ownership !== 'absent') {
      throw new Error(
        `Cannot reach "${targetScope}" to retire "${id}" — nothing was retired. `
        + `The token may be expired or the server unavailable; retry once access is restored.`,
      )
    }
    throw new Error(`Engram "${id}" not found in store "${targetScope}"`)
  }
  const access = await handle.checkRowAccess('retire', { eagerRow: true })
  if (access !== 'ok') throw new Error(`Engram "${id}" not found in store "${targetScope}"`)
  refuseLocked(remoteEngram)
  const removed = await handle.driver.remove(handle.serverId)
  if (removed) told?.('forget', remoteEngram)
  if (!removed) {
    throw new Error(
      `Engram ${id} exists in ${targetScope} but the server refused to retire it — it was NOT removed. `
      + `Check that the token has delete rights for that scope.`,
    )
  }
  plur._appendHistory({
    event: 'engram_retired',
    engram_id: id,
    timestamp: plur._now().toISOString(),
    data: { reason: reason ?? null, routed_to: 'remote', scope: targetScope },
  })
}

async function forgetRemoteWalk(
  plur: Plur,
  id: string,
  targetScope: string | undefined,
  reason: string | undefined,
  warnings: string[],
  refuseLocked: (row: unknown) => void,
  told?: (operation: 'forget' | 'update', row: Engram) => void,
): Promise<MutationOutcome> {
  let refusedBy: string | null = null
  // A forget with unreachable stores never reports plain absence, and continues retiring elsewhere.
  const unreachedStores: string[] = []
  const unreachedNamed: string[] = []

  for (const handle of plur._remoteWalkCandidates(id, { targetScope, includeReadonly: true })) {
    const { entry, driver, serverId, isNamespaced } = handle
    if (entry.readonly === true) {
      const roFound = await handle.getRow()
      if (roFound && plur._rowInStore(roFound, entry)) throw new Error('Cannot retire engram from readonly store')
      continue
    }
    if (plur._remoteOnly && !(await handle.isTeamOwned())) continue
    const ownership = await handle.probeOwnership()
    if (ownership === 'unknown') {
      if (isNamespaced) { unreachedNamed.push(entry.scope ?? entry.url!); continue }
      unreachedStores.push(entry.scope ?? entry.url!)
      logger.warning(`[plur] could not reach "${entry.scope ?? entry.url}" while looking for ${id} — it may hold this engram.`)
      continue
    }
    if (ownership === 'absent') continue
    const found = await handle.getRow()
    if (!found) continue
    const access = await handle.checkRowAccess('retire', { eagerRow: true })
    if (access !== 'ok') continue
    if (plur._remoteOnly && !plur._isDeliverableTeamScope(found.scope)) continue
    refuseLocked(found)
    const removed = await driver.remove(serverId)
    if (removed) {
      told?.('forget', found)
      plur._appendHistory({
        event: 'engram_retired',
        engram_id: id,
        timestamp: plur._now().toISOString(),
        data: { reason: reason ?? null, routed_to: 'remote' },
      })
      const unreached = isNamespaced ? unreachedNamed : unreachedStores
      if (unreached.length > 0) {
        warnings.push(`Retired in ${entry.scope ?? entry.url}. ${unreached.map(u => `"${u}"`).join(' and ')} could not be reached, so a memory with this id there, if any, was not looked at.`)
      }
      return { warnings }
    }
    refusedBy = entry.scope ?? 'a remote store'
  }

  if (refusedBy) {
    throw new Error(
      `Engram ${id} exists in ${refusedBy} but the server refused to retire it — it was NOT removed. `
      + `Check that the token has delete rights for that scope.`,
    )
  }
  if (unreachedNamed.length > 0) {
    throw new Error(
      `Cannot reach ${unreachedNamed.map(u => `"${u}"`).join(' or ')} to retire "${id}" — `
      + `the token may be expired or the server unavailable. `
      + `Retry once access is restored, or pass scope: "${unreachedNamed[0]}" to target that store directly.`,
    )
  }
  throw new Error(
    unreachedStores.length > 0
      ? `Engram not found: ${id} — but ${unreachedStores.length} store(s) could not be reached `
        + `(${unreachedStores.join(', ')}). This is "not found where I could look", not `
        + `"does not exist". Retry, or pass scope explicitly to target a store directly.`
      : `Engram not found: ${id}`,
  )
}

async function prepareUploadCandidate(
  plur: Plur,
  id: string,
  opts: { dryRun?: boolean; includePrivate?: boolean } | undefined,
  pass: WritePass | null,
  results: Map<string, UploadLocalResult>,
  selected: Set<string>,
): Promise<void> {
  await plur._withStoreLock(plur.paths.engrams, async () => {
    plur.reloadConfigIfChanged()
    const corpus = await plur._primaryStore.load()
    const row = corpus.find(e => e.id === id)
    if (!row || row.status !== 'active' || isRemoteOnlyQueued(row)) throw new Error('No active local upload candidate with this id')
    const existingServerId = serverIdOf(row)
    if (existingServerId) { results.set(id, { id, outcome: 'already_on_server', new_id: existingServerId }); return }

    const stays = staysHere(row)
    if (stays?.why === 'readers') {
      results.set(id, { id, outcome: 'failed', error: `Not sent: ${stays.reason}`, ...(opts?.dryRun ? { dry_run: true as const } : {}) }); return
    }
    const storedPrivate = stays !== null
    if (storedPrivate && opts?.includePrivate !== true) {
      results.set(id, { id, outcome: 'skipped_private', ...(opts?.dryRun ? { dry_run: true as const } : {}) }); return
    }
    if (row.commitment === 'draft' && heldBy(row) !== undefined) {
      results.set(id, { id, outcome: 'failed', error: `The extension "${heldBy(row)}" holds this for the owner's review. The owner runs this in a terminal: plur extensions release ${id}` }); return
    }
    const left = unsentContent(plur._withoutExtensionSlots(row))
    if (left.length > 0) {
      results.set(id, { id, outcome: 'failed', error: `Not sent: a team server does not take this part of it: ${left.join(', ')}. It stays here.`, ...(opts?.dryRun ? { dry_run: true as const } : {}) }); return
    }
    const entry = plur._remoteWriteEntry(row.scope)
    if (!entry) throw new Error('This memory has no unambiguous writable server destination')
    const sd = cloneInternalMeta(row)
    const pending = sd._outbox
    if (pending && (pending.target_scope !== row.scope || normalizeEndpointUrl(pending.target_url) !== normalizeEndpointUrl(entry.url!))) {
      throw new Error('This memory is queued for a different destination; resolve its queue first')
    }
    const fields = plur._engramContextFields(row)
    const hits = plur._offendingHitsForScope(fields ? `${row.statement}\n${JSON.stringify(fields)}` : row.statement, row.scope)
    if (hits.length) {
      results.set(id, { id, outcome: 'demoted_secret', ...(opts?.dryRun ? { dry_run: true as const } : {}) })
      if (!opts?.dryRun) {
        sd._demoted = { from: row.scope, to: 'local', patterns: [...new Set(hits.map(h => h.pattern))] }
        delete sd._outbox; row.scope = 'local'; row.visibility = 'private'; setInternalMeta(row, sd)
        await plur._updateEngrams(corpus, [row]); await plur._syncIndex()
      }
      return
    }
    if (opts?.dryRun) { results.set(id, { id, outcome: 'sent', dry_run: true }); return }
    if (pass) {
      try { await pass.ask('update', row, { hold: false }) } catch (err) {
        if (!(err instanceof ExtensionRefusedError)) throw err
        results.set(id, { id, outcome: 'failed', error: err.message }); return
      }
    }
    sd._outbox = pending ?? {
      target_url: entry.url!, target_scope: row.scope, queued_at: new Date().toISOString(),
      last_attempt: '', attempt_count: 0, last_error: '', idempotency_key: randomUUID(),
    }
    setInternalMeta(row, sd)
    if (storedPrivate) delete row.visibility
    await plur._updateEngrams(corpus, [row])
    selected.add(id)
  })
}

export const forgetRescopeMethods: ForgetRescopeMethods & ThisType<Plur> = {
  async forget(id: string, reasonOrOptions?: string | ForgetOptions, more?: ForgetOptions): Promise<MutationOutcome> {
    const given = typeof reasonOrOptions === 'object' && reasonOrOptions !== null ? reasonOrOptions : more
    const reason = typeof reasonOrOptions === 'string' ? reasonOrOptions : given?.reason
    const scope = given?.store
    const options = { force: given?.force, ownerConfirmed: given?.ownerConfirmed, ...(scope !== undefined ? { scope } : {}) }
    let pass: WritePass | null = null
    try { pass = await this._writePass() } catch (err) { logger.warning(`[plur] extensions are not told about forgetting ${id}: ${(err as Error).message}`) }
    const outcome = await this._forget(id, reason, options, (operation, row) => {
      pass?.committed(operation, operation === 'forget' ? { ...row, status: 'retired' } : row)
    })
    if (!this._remoteOnly && !this._readonly && !parseNamespacedId(id)) {
      let left: string[]
      try {
        const row = (await this._loadTargeted([id])).find(e => e.id === id)
        if (row && row.status !== 'retired') return outcome
        left = await this._dropForgottenText(row ?? { id, statement: '' })
      } catch (err) { left = [`the change journal was not checked for ${id}: ${(err as Error).message}`] }
      for (const message of left) logger.warning(`[plur] forget: ${message}`)
      if (left.length > 0) return { ...outcome, warnings: [...outcome.warnings, ...left] }
    } else if (!this._remoteOnly && !this._readonly) {
      const row = await this.rowForChange(id).catch(() => null)
      if (!row || row.status === 'retired') for (const message of this._dropQuotes([id])) logger.warning(`[plur] forget: ${message}`)
    }
    return outcome
  },

  // Forget refuses ambiguous/unverifiable targets and never reports a refused or unreachable store as absent.
  async _forget(id: string, reason: string | undefined, options: { force?: boolean; scope?: string; ownerConfirmed?: boolean } | undefined, told?: (operation: 'forget' | 'update', row: Engram) => void): Promise<MutationOutcome> {
    this._assertWritable()
    const refuseLocked = (row: unknown): void => {
      if (options?.ownerConfirmed !== true && isOwnerLocked(row)) throw lockedForgetError(id, 'forgetting it', this.paths.root, options?.scope)
    }
    if (await forgetInterruptedMove(this, id, reason, options)) return { warnings: [] }
    if (await forgetQueuedRemoteOnly(this, id, options, refuseLocked, told)) return { warnings: [] }

    const warnings: string[] = []
    const targetScope = this._validateExplicitScope(options?.scope, 'plur.forget')
    // Forgetting under an explicit scope claimed by two servers is refused before either server is asked.
    const entry = this._resolveScopedRemoteTarget(targetScope, {
      outcome: 'nothing was retired',
      action: 'retire from',
      localAction: 'retire the LOCAL engram',
    })
    if (entry) {
      await forgetExplicitRemote(this, entry, targetScope!, id, reason, refuseLocked, told)
      return { warnings }
    }

    if (!targetScope) id = await this._resolveNamespacedId(id, 'retire')
    const probedOutsideLock = await this._probePrimaryCollisionBeforeLock(id, {
      targetScope,
      onlyIf: row => row.status !== 'retired',
      decide: probes => this._decideForgetProbes(id, probes, warnings),
    })
    const logForget = (before: number, after: number, more: Record<string, unknown> = {}) => this._appendHistory({
      event: after === 0 ? 'engram_retired' : 'engram_decremented',
      engram_id: id,
      timestamp: this._now().toISOString(),
      data: { reason: reason ?? null, write_count_before: before, write_count_after: after, ...more },
    })

    // Forgetting an already retired memory never writes a second retirement; queued pushes are always cancelled.
    const foundInPrimary = await this._mutatePrimaryRow(id, async ({ engram }) => {
      if (!targetScope && !probedOutsideLock && engram.status !== 'retired') {
        this._decideForgetProbes(id, await this._probeIdCollisions(id), warnings)
      }
      if (engram.status === 'retired') return { write: false, result: true }
      refuseLocked(engram)
      const { before, after } = countForget(engram, options?.force, reason, this._now())
      const ob = internalMetaOf(engram)?._outbox
      if (after === 0 && ob) {
        const sd = cloneInternalMeta(engram)
        withdrawSent(sd, ob, this._now().toISOString())
        delete sd._outbox
        setInternalMeta(engram, sd)
      }
      return {
        write: true,
        result: true,
        afterWrite: () => {
          told?.(after === 0 ? 'forget' : 'update', engram)
          logForget(before, after)
        },
      }
    })
    if (foundInPrimary) return { warnings }

    let secondaryCounts: { before: number; after: number } | null = null
    const handledSecondary = await this._mutateSecondaryRow(id, {
      readonlyError: 'Cannot retire engram from readonly store',
      mutate: ({ engram }) => {
        if (engram.status === 'retired') return 'noop'
        refuseLocked(engram)
        secondaryCounts = countForget(engram, options?.force, reason, this._now())
        return 'mutated'
      },
      afterWrite: (engram, storeInfo) => {
        const counts = secondaryCounts!
        told?.(counts.after === 0 ? 'forget' : 'update', { ...engram, id, _storeScope: this.config.stores?.find(s => s.path === storeInfo.path)?.scope } as Engram)
        logForget(counts.before, counts.after, { routed_to: 'secondary-store' })
      },
    })
    if (handledSecondary) return { warnings }

    this._assertScopeAllowsRemoteWalk(id, targetScope)
    return forgetRemoteWalk(this, id, targetScope, reason, warnings, refuseLocked, told)
  },

  async listUploadCandidates(authorizedScopes: string[]): Promise<UploadCandidate[]> {
    this._remoteOnlyRefuseLocalStore('Listing local upload candidates')
    const authorized = new Set(authorizedScopes)
    return (await this._loadCached(this.paths.engrams))
      .filter(row => row.status === 'active' && !hasRestrictedReaders(row) && !serverIdOf(row) && !isFromRemoteStore(row) && !isRemoteOnlyQueued(row))
      .map(row => ({
        id: row.id, scope: row.scope, statement: row.statement, proposed: authorized.has(row.scope) ? row.scope : null,
        ...(isStoredPrivate(row) ? { private: true as const } : {}),
      }))
  },

  async uploadLocal(ids: string[], opts?: { dryRun?: boolean; includePrivate?: boolean }): Promise<{ results: UploadLocalResult[] }> {
    this._assertWritable()
    this._remoteOnlyRefuseLocalStore('Uploading local memories')
    const results = new Map<string, UploadLocalResult>()
    const selected = new Set<string>()
    const pass = await this._writePass()
    for (const id of new Set(ids)) {
      try {
        await prepareUploadCandidate(this, id, opts, pass, results, selected)
      } catch {
        results.set(id, { id, outcome: 'failed', error: 'Could not prepare this memory; check the local store and its writable server destination' })
      }
    }
    if (selected.size) {
      let remaining: Engram[]
      try {
        await this._runOutboxFlush({ force: true }, { ids: selected, results })
        remaining = await this._primaryStore.load()
      } catch {
        for (const id of selected) {
          results.set(id, { ...results.get(id), id, outcome: 'failed', error: 'Upload could not finish local bookkeeping; inspect the outbox before retrying' })
        }
        return { results: [...new Set(ids)].map(id => results.get(id)!) }
      }
      for (const id of selected) {
        const row = remaining.find(e => e.id === id)
        const sd = internalMetaOf(row)
        if (results.has(id)) {
          if (row) results.set(id, { ...results.get(id)!, outcome: 'failed', error: 'The local memory changed during delivery; its accepted server copy is being reconciled through the outbox' })
          continue
        }
        if (sd?._demoted && !sd._outbox) results.set(id, { id, outcome: 'demoted_secret' })
        else if (sd?._outbox) results.set(id, { id, outcome: classifyOutboxFailure(sd._outbox).state === 'needs_action' ? 'failed' : 'queued' })
        else results.set(id, { id, outcome: 'failed', error: 'Delivery was not confirmed; the local row changed during upload' })
      }
    }
    return { results: [...new Set(ids)].map(id => results.get(id)!) }
  },

  // A save queued from a remote-only folder is never moved by rescope; a readonly target store is refused up front.
  async rescope(idOrIds: string | string[], targetScope: string, options?: RescopeOptions): Promise<{ results: RescopeResult[]; success: boolean }> {
    this._assertWritable()
    const ids = Array.isArray(idOrIds) ? idOrIds : [idOrIds]
    if (ids.length === 0) throw new TypeError('plur.rescope: provide at least one engram id')
    if (typeof targetScope !== 'string' || targetScope.trim() === '') {
      throw new TypeError('plur.rescope: target scope must be a non-empty string')
    }
    const target = targetScope.trim()
    this.reloadConfigIfChanged()
    const lockedOut = this._scopeLock ? scopeLockMoveRefusal(this._scopeLock, target) : null
    if (lockedOut) throw lockedOut
    {
      const primary = await this._loadCached(this.paths.engrams)
      for (const id of ids) {
        const row = primary.find(e => e.id === id)
        if (row && isRemoteOnlyQueued(row)) throw this._queuedStaysRemote(row)
        if (this._remoteOnly && row) throw this._remoteOnlyError('local-row', target, 'Rescoping')
      }
      if (this._remoteOnly && (!isSharedScope(target) || !this._isRemoteWriteScope(target))) {
        throw this._remoteOnlyError(isSharedScope(target) ? 'local-only-scope' : 'personal-scope', target)
      }
    }

    const { route, remoteDriver } = this._rescopeRoute(target)
    const opts = { dryRun: options?.dry_run === true, keepLocal: options?.keep_local === true, includePrivate: options?.include_private === true, ownerConfirmed: options?.ownerConfirmed === true }
    const results: Array<RescopeResult | RescopeStep> = []
    const moved: MovedInBatch[] = []
    const sends = route === 'remote' && !opts.dryRun ? await this._recordMoves(ids, target, remoteDriver!.endpointUrl, opts) : new Map<string, MoveSend & { again?: boolean; unsettled?: boolean }>()
    for (const id of ids) {
      const send = sends.get(id)
      sends.delete(id)
      if (send) touchMoves(this.paths.root)
      const r = send?.unsettled ? { id, status: 'error' as const, to_scope: target, error: copyPending(id, target) }
        : await this._rescopeOne(id, target, route, remoteDriver, opts, moved, send)
      results.push(r)
      if (send && ('change' in r ? !r.sent : !send.again)) forgetMove(this.paths.root, id, [send.key])
    }
    return await this._finishRescope(results)
  },

  async _recordMoves(ids: string[], target: string, url: string, opts: { keepLocal: boolean; includePrivate: boolean }): Promise<Map<string, MoveSend & { again?: boolean; unsettled?: boolean }>> {
    return recordRescopeMoves(this, ids, target, url, opts)
  },

  async _finishRescope(pending: Array<RescopeResult | RescopeStep>): Promise<{ results: RescopeResult[]; success: boolean }> {
    return finishRescopeBatch(this, pending)
  },

  async _rescopeOne(id: string, target: string, route: 'remote' | 'local', remoteDriver: RemoteStore | null, opts: { dryRun: boolean; keepLocal: boolean; includePrivate: boolean; ownerConfirmed: boolean }, moved: MovedInBatch[], send?: MoveSend): Promise<RescopeResult | RescopeStep> {
    return rescopeOne(this, id, target, route, remoteDriver, opts, moved, send)
  },

  _retireRescopedSource(id: string, toScope: string, newId: string, result: (error?: Error) => RescopeResult, content: string): RescopeStep {
    return retireRescopedSource(this, id, toScope, newId, result, content)
  },

  _rescopeRoute(target: string): { route: 'remote'; remoteDriver: RemoteStore } | { route: 'local'; remoteDriver: null } {
    return resolveRescopeRoute(this, target)
  },

  async planRescope(): Promise<RescopePlan> {
    this._remoteOnlyRefuseLocalStore('Planning a rescope of personal memories (run it outside the remote-only folder)')
    this.reloadConfigIfChanged()
    const cfg = this.config.scope_routing ?? {}
    const scopes = this._writableScopeMetadata()
    const rows = await this._loadCached(this.paths.engrams)
    const items: RescopePlanItem[] = []
    const unmapped: string[] = []
    let considered = 0
    for (const e of rows) {
      if (e.status !== 'active' || e.scope !== 'global' || isRemoteOnlyQueued(e)) continue
      considered++
      const candidates = rankScopes(
        { statement: e.statement, domain: e.domain, tags: e.tags },
        scopes,
        cfg.weight_tag !== undefined ? { weightTag: cfg.weight_tag } : undefined,
      )
      const decision = decideAutoRoute(candidates, {
        matchThreshold: cfg.match_threshold ?? SCOPE_MATCH_THRESHOLD,
        allowSharedScope: true,
        refuseScope: s => this._refuseRemotePersonalAutoRoute(s),
      })
      if (decision.action !== 'route' || !decision.scope || !decision.candidate) { unmapped.push(e.id); continue }
      let route: 'local' | 'remote' | 'invalid'
      try { route = this._rescopeRoute(decision.scope).route } catch { route = 'invalid' }
      items.push({
        id: e.id,
        from_scope: 'global',
        to_scope: decision.scope,
        route,
        confidence: Math.round(decision.candidate.confidence * 1000) / 1000,
        reason: decision.candidate.reason,
        ...(e.domain ? { domain: e.domain } : {}),
        statement: e.statement.length > 120 ? e.statement.slice(0, 117) + '...' : e.statement,
      })
    }
    return {
      version: 1,
      kind: 'plur.rescope-plan',
      created_at: this._now().toISOString(),
      considered,
      items,
      unmapped: { count: unmapped.length, ids: unmapped },
    }
  },

  // Applying a rescope plan refuses any item whose from_scope is not global.
  async applyRescopePlan(plan: RescopePlan, options: { limit?: number } = {}): Promise<RescopeApplyResult> {
    this._assertWritable()
    this._remoteOnlyRefuseLocalStore('Applying a rescope plan (run it outside the remote-only folder)')
    if (!plan || plan.kind !== 'plur.rescope-plan' || !Array.isArray(plan.items)) {
      throw new TypeError('applyRescopePlan: not a rescope plan (expected kind "plur.rescope-plan")')
    }
    const limit = options.limit ?? Infinity
    if (!(limit >= 1)) throw new TypeError('applyRescopePlan: limit must be at least 1')
    this.reloadConfigIfChanged()
    const refused: RescopeApplyResult['refused'] = []
    const local: RescopePlanItem[] = []
    const routes = new Map<string, string | null>()
    for (const item of plan.items) {
      if (item.from_scope !== 'global') {
        refused.push({ id: item.id, to_scope: item.to_scope, reason: `from_scope "${String(item.from_scope)}" is not global: a rescope plan only moves global engrams (use plur rescope ${item.id} --to ${item.to_scope} to move this one explicitly)` })
        continue
      }
      if (!routes.has(item.to_scope)) {
        try {
          routes.set(item.to_scope, this._rescopeRoute(item.to_scope).route === 'remote'
            ? `"${item.to_scope}" is held on a team server; a remote move cannot be journalled or undone here. Move it explicitly with: plur rescope ${item.id} --to ${item.to_scope}`
            : null)
        } catch (err) { routes.set(item.to_scope, (err as Error).message) }
      }
      const why = routes.get(item.to_scope)
      if (why) refused.push({ id: item.id, to_scope: item.to_scope, reason: why.replace(/plur rescope \S+ --to/, `plur rescope ${item.id} --to`) })
      else local.push(item)
    }

    const now = this._now().toISOString()
    const decide = (get: (id: string) => Engram | undefined, all: () => Engram[]) => {
      const moves: Array<{ item: RescopePlanItem; row: Engram }> = []
      const why: RescopeApplyResult['refused'] = []
      let byHash: Map<string, Engram[]> | null = null
      for (const item of local) {
        if (moves.length >= limit) break
        const row = get(item.id)
        const no = (reason: string) => why.push({ id: item.id, to_scope: item.to_scope, reason })
        if (!row) { no('not in the local primary store (only locally owned rows can be moved here)'); continue }
        if (row.status !== 'active') { no(`not active (${row.status}) — changed since the plan`); continue }
        if (isOwnerLocked(row)) {
          no(lockedMemoryError(item.id, 'moving it to another scope', ['rescope', item.id, '--to', { scope: item.to_scope }], this.paths.root, 'plur rescope <id> --to <scope>').message); continue
        }
        if (row.scope !== item.from_scope) { no(`no longer ${item.from_scope} (now ${row.scope}) — changed since the plan`); continue }
        if (isRemoteOnlyQueued(row) || internalMetaOf(row)?._outbox) {
          no(`has a queued delivery to a team server, so it is not locally owned; use plur rescope ${item.id} --to ${item.to_scope}`); continue
        }
        const ctx = this._engramContextFields(row)
        const offending = this._offendingHitsForScope(ctx ? `${row.statement}\n${JSON.stringify(ctx)}` : row.statement, item.to_scope)
        if (offending.length > 0) {
          no(`blocked: sensitive content (${[...new Set(offending.map(h => h.pattern))].join(', ')}) must not reach "${item.to_scope}"`); continue
        }
        if (!byHash) {
          byHash = new Map()
          for (const e of all()) {
            if (e.status !== 'active') continue
            if (e.content_hash) byHash.set(e.content_hash, [...(byHash.get(e.content_hash) ?? []), e])
          }
        }
        // Rescoping a memory whose identical content already exists at the target always succeeds without duplicating.
        const same = sameContent(row.statement)
        const alike = same ? [computeContentHash(row.statement), legacyContentHash(row.statement)].flatMap(h => byHash!.get(h) ?? []) : []
        const twin = alike.find(e => e.id !== row.id && e.scope === item.to_scope && same!(e))
        if (twin) { no(`an identical engram is already in ${item.to_scope} (${twin.id}); use plur rescope ${item.id} --to ${item.to_scope} to retire this copy`); continue }
        moves.push({ item, row })
      }
      return { moves, why }
    }

    const { change, result } = await this._applyPreviewedChange(
      'rescope.apply',
      { plan_created_at: plan.created_at, limit: options.limit ?? null },
      {
        decide,
        hasChanges: r => r.moves.length > 0,
        stage: (tx, r) => {
          for (const { item, row } of r.moves) {
            rewriteScopeInPlace(row, item.to_scope, now)
            tx.put(row)
          }
        },
      },
    )
    if (!change) return { change: null, applied: [], refused: [...refused, ...result.why] }
    const applied = result.moves.map(({ item }) => ({ id: item.id, from_scope: item.from_scope, to_scope: item.to_scope }))
    for (const a of applied) {
      this._appendHistory({
        event: 'engram_rescoped', engram_id: a.id, timestamp: now,
        data: { from_scope: a.from_scope, to_scope: a.to_scope, new_id: a.id, routed_to: 'local', change_id: change.id },
      })
    }
    return { change, applied, refused: [...refused, ...result.why] }
  },
}
