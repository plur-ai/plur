import { namedStore, type StoreOption } from './feedback-pin.js'
import { staysHere, type Stays } from '../may-leave.js'
import { editMoves, endMove, forgetMove, holdsMove, readMoves, removeSent, touchMoves, type MoveSend } from '../move-record.js'
import { lacksContent, movedContent, unsentContent } from '../unsent-content.js'
import { addRemoval, removalOf, sameServer, textHash, withdrawSent, withoutContent, type QueuedWrite, type Removal } from '../outbox-write.js'
import { heldBy } from './write-pass.js'
import { ExtensionRefusedError } from '../extensions/refused.js'
import type { WritePass } from './write-pass.js'
import { randomUUID } from 'crypto'
import { computeContentHash, legacyContentHash, sameContent } from '../content-hash.js'
import { Plur } from '../index.js'
import type { RescopeApplyResult, RescopePlan, RescopePlanItem } from './types.js'
import { logger } from '../logger.js'
import { classifyOutboxFailure } from '../outbox-health.js'
import { classifyRemoteFailure, isAuthFailure, mayHaveStored } from '../remote-failure.js'
import type { Engram } from '../schemas/engram.js'
import { assertScopeNamesATarget, isLocalOnlyScope, isStorelessScope, STORELESS_SCOPE_FAMILIES } from '../scope-target.js'
import { isSharedScope } from '../scope-util.js'
import { safeOrigin } from '../store-expand.js'
import { resolveScopeTarget } from '../store-resolver.js'
import { hasRestrictedReaders } from '../readers.js'
import { isStoredPrivate, STORED_PRIVATE_REASON } from '../visibility.js'
import { normalizeEndpointUrl, RemoteStore } from '../store/remote-store.js'
import type { UploadLocalResult } from '../types.js'
import { REMOTE_PROBE_TIMEOUT_MS } from './helpers.js'
import { type MutationOutcome, type RescopeOptions, type RescopeResult } from './types.js'

import { SCOPE_MATCH_THRESHOLD, decideAutoRoute, rankScopes } from '../scope-routing.js'
import { parseNamespacedId } from '../engrams.js'
import { isOwnerLocked, lockedForgetError, lockedMemoryError } from '../locked.js'
/** The local half of one engram's rescope, made later with the others. */
export interface RescopeStep {
  id: string
  /** A request went out for it, so its move record is settled by this step. */
  sent?: true
  /** Only once this other engram of the batch has moved: this one is its duplicate. */
  after?: string
  /** Change the row as it is now, under the store lock. False: leave it. */
  change(row: Engram): boolean | Promise<boolean>
  /** The result, once the write is done (`landed`) or has failed (`error`). */
  done(landed: boolean, error?: Error): RescopeResult
}

/** An engram this batch already moved to the target. */
export interface MovedInBatch { id: string; statement: string; newId: string; row: Engram }

export interface ForgetOptions extends StoreOption {
  /** Recorded in the history and on the memory. */
  reason?: string
  /** Retire it now, however often it was saved. */
  force?: boolean
  /** The owner confirmed it, which a locked memory needs. */
  ownerConfirmed?: boolean
}

export interface ForgetRescopeMethods {
  /** Set engram status to 'retired'. Supports primary and store engrams.
   *
   * options.force=true bypasses write_count and retires immediately,
   * regardless of how many sources reference the engram. Use for explicit
   * user-facing forget (MCP plur_forget), where one call = full retirement.
   * The default decrement-until-zero behavior is for internal dedup tracking
   * (two agents learned the same fact; one forgets, the other's reference
   * should remain).
   *
   * A memory the owner locked is refused (`LockedMemoryError`) unless
   * `ownerConfirmed` is true; see locked.ts. */
  forget(id: string, options?: ForgetOptions): Promise<MutationOutcome>
  /** @deprecated Give the reason and the store in the options: `{ reason, store }`. */
  forget(id: string, reason?: string, options?: ForgetOptions): Promise<MutationOutcome>

  /**
   * Active primary-store rows eligible for an explicit upload proposal.
   * `private: true` marks a row whose stored visibility is `private` — the
   * user's mark, or the default an earlier version wrote on every row; the two
   * cannot be told apart. It is listed so a caller can show it, and
   * `uploadLocal` sends it only with `includePrivate`.
   */
  listUploadCandidates(authorizedScopes: string[]): Promise<Array<{ id: string; scope: string; statement: string; proposed: string | null; private?: true }>>

  /**
   * Queue selected primary rows through the existing guarded outbox path.
   * A row whose stored visibility is `private` is reported `skipped_private`
   * and left exactly as it was, unless `includePrivate` is true for this call;
   * then its private mark is removed in the write that queues it.
   */
  uploadLocal(ids: string[], opts?: { dryRun?: boolean; includePrivate?: boolean }): Promise<{ results: UploadLocalResult[] }>

  /**
   * Move existing engram(s) to `targetScope` (`learn()` dedup no-ops a re-emit,
   * `plur_promote` never changes scope). Batch-first: per-id outcomes; `dry_run` mutates nothing.
   * - REMOTE target: push a copy (provenance in `source`, `_rescoped_from`), then unless
   *   `keep_local` retire the source (`superseded_by`). NO outbox: a failed push leaves it untouched.
   * - LOCAL-family target: rewrite `scope` in place under the store lock, keeping id and history.
   * Guards: unknown target scopes fail early; readonly stores are refused; a
   * shared/remote target re-scans full content and BLOCKS on a hit (never demotes);
   * an identical active engram at the target is idempotent success.
   */
  rescope(idOrIds: string | string[], targetScope: string, options?: RescopeOptions): Promise<{ results: RescopeResult[]; success: boolean }>

  /** Record, on each row a move is about to send, the key it goes under. */
  /** @internal */
  _recordMoves(ids: string[], target: string, url: string, opts: { keepLocal: boolean; includePrivate: boolean }): Promise<Map<string, MoveSend & { again?: boolean; unsettled?: boolean }>>

  /**
   * One engram's rescope up to its local change, which {@link _finishRescope}
   * makes; see {@link rescope} for the contract. `moved`: what this batch has
   * moved so far, for the duplicate check.
   */
  /** @internal */
  _rescopeOne(id: string, target: string, route: 'remote' | 'local', remoteDriver: RemoteStore | null, opts: { dryRun: boolean; keepLocal: boolean; includePrivate: boolean; ownerConfirmed: boolean }, moved: MovedInBatch[], send?: MoveSend): Promise<RescopeResult | RescopeStep>

  /** Make the local changes of a rescope in one locked write, and say per engram how it went. */
  /** @internal */
  _finishRescope(pending: Array<RescopeResult | RescopeStep>): Promise<{ results: RescopeResult[]; success: boolean }>

  /**
   * Soft-retire the local source of a successful rescope, with a
   * supersedes-style link to the copy now living at the target.
   * UNCONDITIONAL retirement, deliberately NOT the reference-counted
   * `forget()` path: the engram did not lose one referent, it MOVED, so a
   * write_count > 1 must not leave a still-active local duplicate
   * the duplicate check (the hash cannot resurrect the source) and from every
   * injection/list surface (status filters).
   */
  /** @internal */
  _retireRescopedSource(id: string, toScope: string, newId: string, result: (error?: Error) => RescopeResult, content: string): RescopeStep

  /**
   * Which route a rescope to `target` takes (#676 constraint 4): `remote` for
   * a writable URL-backed store, `local` for a local-family scope or a path
   * store. Throws for a readonly store or an unmatched scope. Shared by
   * {@link rescope} and the journalled plan apply, so the two cannot
   * disagree about what a target is.
   */
  /** @internal */
  _rescopeRoute(target: string): { route: 'remote'; remoteDriver: RemoteStore } | { route: 'local'; remoteDriver: null }

  /**
   * Propose a scope for every active global engram in the local primary store,
   * from the SAME deterministic router the write path uses
   * (`rankScopes` over the scopes' `covers` + `decideAutoRoute`; a conforming
   * `<org>.<team>.<area>` domain is the signal it weighs most). Shared scopes
   * are allowed as targets — unlike an unscoped write, a plan is read by a
   * person before it is applied. Engrams the router cannot place stay global
   * and are counted. Reads only; changes nothing.
   */
  planRescope(): Promise<RescopePlan>

  /**
   * Apply a rescope plan through the change journal: one journalled
   * change, undoable with {@link undoChange}. Uses rescope's own local route
   * (`_rescopeRoute`, `_rewriteScopeInPlace`, the sensitivity guard), so the
   * moved row keeps its id, activation and history.
   *
   * Applies only to locally owned rows moving to scopes kept on this machine
   * (local-family or a path store). Everything else is REFUSED, per item,
   * with the reason: a target held on a team server (a remote push cannot be
   * journalled or undone here — `plur rescope <id> --to <scope>` does it
   * explicitly), a row with a queued delivery, a row no longer global or
   * gone since the plan, a sensitivity hit, an identical engram already at
   * the target. `limit` stops after that many rows have been moved.
   */
  applyRescopePlan(plan: RescopePlan, options?: { limit?: number }): Promise<RescopeApplyResult>

  /** @internal */
  _forget(id: string, reason: string | undefined, options: { force?: boolean; scope?: string; ownerConfirmed?: boolean } | undefined, told?: (operation: 'forget' | 'update', row: Engram) => void): Promise<MutationOutcome>
}

/** One forget of `engram`: one save fewer, or with `force` none left. At none it is retired, in place. */
function countForget(engram: Engram, force: boolean | undefined, reason: string | undefined, now: Date): { before: number; after: number } {
  // Legacy engrams may lack `write_count`. The parse-time migration in
  // engrams.ts covers local YAML, but NOT rows reshaped from a remote store
  // (RemoteRowSchema is passthrough), so a server row may still carry the
  // old `reference_count` key. Read the old name before falling back to the
  // sources-length heuristic, so legacy cross-store dups don't get
  // prematurely retired.
  const before: number = engram.write_count ?? (engram as any).reference_count ?? Math.max(1, ((engram as any).sources?.length ?? 1))
  const after = force ? 0 : Math.max(0, before - 1)
  engram.write_count = after
  if (after === 0) {
    engram.status = 'retired'
    engram.updated_at = now.toISOString()
    if (reason && !engram.rationale) engram.rationale = `Retired: ${reason}`
  }
  return { before, after }
}

/** Is a copy of this memory in `scope` on a server still to be removed? */
function removalPending(row: Engram, scope: string): boolean {
  let r = (row as { structured_data?: { _retireRemote?: Removal } }).structured_data?._retireRemote
  while (r && r.target_scope !== scope) r = r.then
  return r !== undefined
}
const copyPending = (id: string, scope: string): string =>
  `${id} stays here: an earlier copy may already be at "${scope}" and has to be removed first. Run \`plur outbox --flush\`, then move it again.`

export const forgetRescopeMethods: ForgetRescopeMethods & ThisType<Plur> = {
  async forget(id: string, reasonOrOptions?: string | ForgetOptions, more?: ForgetOptions): Promise<MutationOutcome> {
    const given = typeof reasonOrOptions === 'object' && reasonOrOptions !== null ? reasonOrOptions : more
    const reason = typeof reasonOrOptions === 'string' ? reasonOrOptions : given?.reason
    const scope = namedStore(given, 'plur.forget')
    const options = { force: given?.force, ownerConfirmed: given?.ownerConfirmed, ...(scope !== undefined ? { scope } : {}) }
    // Extensions are told about a forget and cannot stop one: whatever
    // happens to them, the memory is forgotten.
    let pass: WritePass | null = null
    try { pass = await this._writePass() } catch (err) { logger.warning(`[plur] extensions are not told about forgetting ${id}: ${(err as Error).message}`) }
    const outcome = await this._forget(id, reason, options, (operation, row) => {
      // A memory saved more than once and forgotten once is still there, with a lower count.
      pass?.committed(operation, operation === 'forget' ? { ...row, status: 'retired' } : row)
    })
    // A row forget retired or deleted in the local store is redacted from the
    // change journal; one still active (write_count above zero) is not.
    if (!this._remoteOnly && !this._readonly && !parseNamespacedId(id)) {
      let left: string[]
      try {
        const row = (await this._loadTargeted([id])).find(e => e.id === id)
        if (row && row.status !== 'retired') return outcome
        left = await this._dropForgottenText(row ?? { id, statement: '' })
      } catch (err) { left = [`the change journal was not checked for ${id}: ${(err as Error).message}`] }
      // The row is forgotten, but its content may still sit in those files:
      // the caller is told, not only the log.
      for (const message of left) logger.warning(`[plur] forget: ${message}`)
      if (left.length > 0) return { ...outcome, warnings: [...outcome.warnings, ...left] }
    } else if (!this._remoteOnly && !this._readonly) {
      // In another store. One still active there (saved several times) keeps its quotes.
      const row = await this.rowForChange(id).catch(() => null)
      if (!row || row.status === 'retired') for (const message of this._dropQuotes([id])) logger.warning(`[plur] forget: ${message}`)
    }
    return outcome
  },

  async _forget(id: string, reason: string | undefined, options: { force?: boolean; scope?: string; ownerConfirmed?: boolean } | undefined, told?: (operation: 'forget' | 'update', row: Engram) => void): Promise<MutationOutcome> {
    this._assertWritable()
    const refuseLocked = (row: unknown): void => {
      if (options?.ownerConfirmed !== true && isOwnerLocked(row)) throw lockedForgetError(id, 'forgetting it', this.paths.root, options?.scope)
    }
    // The source of an interrupted move, gone from this machine: a row without
    // any text carries the removal of the copy the move may have left.
    if (!this._remoteOnly && readMoves(this.paths.root)[id] && !(options?.scope && this._isRemoteBackedScope(options.scope))) {
      const queued = await this._withStoreLock(this.paths.engrams, async () => {
        const corpus = await this._primaryStore.load()
        const sends = readMoves(this.paths.root)[id] ?? []
        if (sends.length === 0 || corpus.some(e => e.id === id)) return false
        const now = this._now().toISOString()
        const row = { ...this._buildEngramShape('(moved, then forgotten)', sends[0].from, undefined, now), id, status: 'retired' } as Engram
        ;(row as { structured_data?: unknown }).structured_data = undefined
        removeSent(row, sends, now)
        await this._appendEngram(corpus, row)
        forgetMove(this.paths.root, id, sends.map(m => m.key))
        this._appendHistory({ event: 'engram_retired', engram_id: id, timestamp: now, data: { reason: reason ?? null, routed_to: 'interrupted-move' } })
        return true
      })
      if (queued) return { warnings: [] }
    }
    // Remote-only mode: a save queued from a remote-only folder is DELETED,
    // not retired, since a retired row would keep its content on this
    // machine. Any other row this store holds is refused while bound.
    {
      const queued = (await this._basePrimaryStore.loadCached()).find(e => e.id === id)
      // Deleted whatever local scope the caller names; retiring would keep
      // its content here.
      const localForget = !options?.scope || !this._isRemoteBackedScope(options.scope) || options.scope === queued?.scope
      if (queued && Plur._isRemoteOnlyQueued(queued) && localForget) {
        await this._withStoreLock(this.paths.engrams, async () => {
          // The unguarded store: the row may belong to another remote-only
          // folder than the one this instance is bound to (if any).
          const fresh = await this._basePrimaryStore.load()
          refuseLocked(fresh.find(e => e.id === id))
          const gone = fresh.find(e => e.id === id) as any
          if (!gone) return
          // Its content goes. What a server may hold of it still has to be
          // removed there, so a row without any of the text carries that.
          const sd: Record<string, unknown> = { ...(gone.structured_data?._retireRemote ? { _retireRemote: gone.structured_data._retireRemote } : {}) }
          withdrawSent(sd, gone.structured_data._outbox, this._now().toISOString())
          const kept = fresh.flatMap(e => e.id !== id ? [e] : !sd._retireRemote ? [] : [withoutContent({ ...e, structured_data: sd } as Engram, '(forgotten)')])
          await this._basePrimaryStore.save(kept, { allowShrink: true })
          await this._syncIndex()
          told?.('forget', gone as Engram)
        })
        this._appendHistory({
          event: 'engram_retired', engram_id: id, timestamp: this._now().toISOString(),
          // No reason text: it can quote the save.
          data: { deleted_queued_remote_only: true },
        })
        return { warnings: [] }
      }
      await this._remoteOnlyRefuseLocalRow(id, 'Forgetting', options?.scope)
    }
    const warnings: string[] = []

    // Scope-targeted routing. Ids are minted PER STORE, so one bare id can name
    // several unrelated engrams; resolving primary-first and retiring whichever
    // came back could destroy the wrong engram.
    //
    // Same shape as the feedback disambiguation: `scope` routes directly, and
    // an unqualified id that resolves in more than one place is an error.
    // `forget` is destructive, so refusing beats guessing by a wider margin
    // here than it does for feedback.
    const targetScope = options?.scope
    if (targetScope !== undefined && (typeof targetScope !== 'string' || targetScope.trim() === '')) {
      throw new TypeError('plur.forget: scope must be a non-empty string')
    }
    // Pick up out-of-process config edits so a store registered after startup
    // is a valid target without a restart (mirrors rescope()). A stale
    // in-memory config would make the validation below reject a scope that is
    // in fact configured.
    if (targetScope) this.reloadConfigIfChanged()
    if (targetScope && targetScope !== 'primary') {
      // Resolver lookup: exact match, and a scope two servers claim is refused
      // before either is asked to delete.
      const entry = this._scopedUrlEntry(targetScope, 'nothing was retired')
      if (entry) {
        if (entry.readonly === true) throw new Error('Cannot retire engram from readonly store')
        const serverId = this._stripForScope(id, entry.scope)
        const driver = this._getRemoteDriver({ url: entry.url!, token: entry.token, scope: entry.scope })
        const remoteEngram = await driver.getById(serverId)
        // `getById` answers null both for a 404 and for a server that did not
        // answer; only the first is absence.
        if (!remoteEngram) {
          const ownership = driver.probeById
            ? await driver.probeById(serverId, { signal: AbortSignal.timeout(REMOTE_PROBE_TIMEOUT_MS) }) : 'absent'
          if (ownership !== 'absent') {
            throw new Error(
              `Cannot reach "${targetScope}" to retire "${id}" — nothing was retired. `
              + `The token may be expired or the server unavailable; retry once access is restored.`,
            )
          }
          throw new Error(`Engram "${id}" not found in store "${targetScope}"`)
        }
        // Another store's row on the same server, a read-only one's perhaps.
        if (!this._rowInStore(remoteEngram, entry)) throw new Error(`Engram "${id}" not found in store "${targetScope}"`)
        refuseLocked(remoteEngram)
        const removed = await driver.remove(serverId)
        if (removed) told?.('forget', remoteEngram)
        if (!removed) {
          throw new Error(
            `Engram ${id} exists in ${targetScope} but the server refused to retire it — it was NOT removed. `
            + `Check that the token has delete rights for that scope.`,
          )
        }
        this._appendHistory({
          event: 'engram_retired',
          engram_id: id,
          timestamp: this._now().toISOString(),
          data: { reason: reason ?? null, routed_to: 'remote', scope: targetScope },
        })
        return { warnings }
      }
      // No URL-backed store carries this scope. Because `targetScope` is
      // truthy, the `if (!targetScope)` ambiguity guard below is skipped, so a
      // MISTYPED scope would silently disable the guard and restore
      // first-match-wins on exactly the id the guard exists to refuse.
      //
      // So validate that the scope names something before trusting it as a
      // disambiguation signal. Same rule and same wording as rescope(): a scope
      // that reaches neither a local family nor a configured store is a caller
      // error, not a hint.
      assertScopeNamesATarget(
        targetScope, this.config.stores ?? [], 'retire from', 'retire the LOCAL engram',
      )
      // Past this point the scope names a local-family or non-URL store, so it
      // is a genuine disambiguation signal and the ambiguity guard is
      // deliberately skipped: the caller has already said which side they mean.
    }

    // A namespaced id retires in the one store it names: an old-form id shared
    // by several stores is resolved, or refused.
    if (!targetScope) id = await this._resolveNamespacedId(id, 'retire')

    // Check primary first.
    // Reference-counted retirement: decrement write_count; only physically
    // retire when it reaches 0. forget() called N times on an engram with
    // write_count=N retires it; called fewer times, the engram stays active
    // with a lower count. options.force=true retires immediately.
    // The collision probe runs OUTSIDE the store lock, so a hanging remote
    // cannot hold the lock every other writer needs; each probe is bounded.
    // Only for a bare id with no scope that names a live local row.
    let probedOutsideLock = false
    // No url store, nothing to probe, and no extra read.
    if (!targetScope && this._hasUrlStore()) {
      const pre = (await this._loadTargeted([id])).find(e => e.id === id)
      if (pre && pre.status !== 'retired') {
        this._decideForgetProbes(id, await this._probeIdCollisions(id), warnings)
        probedOutsideLock = true
      }
    }
    const logForget = (before: number, after: number, more: Record<string, unknown> = {}) => this._appendHistory({
      event: after === 0 ? 'engram_retired' : 'engram_decremented',
      engram_id: id,
      timestamp: this._now().toISOString(),
      data: { reason: reason ?? null, write_count_before: before, write_count_after: after, ...more },
    })
    const foundInPrimary = await this._withStoreLock(this.paths.engrams, async () => {
      // Targeted read: a miss still means "not in the primary store"
      // and still falls through to the secondary stores below.
      const engrams = await this._loadTargeted([id])
      const engram = engrams.find(e => e.id === id)
      if (!engram) return false

      // Ambiguity guard, past the not-found return: only an id that resolves in
      // more than one place is ambiguous; remote-only ids route straight through.
      // A cold cache must not downgrade to first-match-wins: fall back to a
      // bounded live lookup, and refuse if it cannot complete (scope: "primary"
      // skips this). Normally probed before the lock (`probedOutsideLock`); here
      // only for a row that appeared in between.
      if (!targetScope && !probedOutsideLock && engram.status !== 'retired') {
        this._decideForgetProbes(id, await this._probeIdCollisions(id), warnings)
      }

      // Already retired: nothing to do. An explicitly-scoped forget skips the
      // MCP layer's prior getById, so without this a second scoped forget would
      // rewrite the row and append a SECOND `engram_retired` event. History is
      // the audit trail for a destructive irreversible operation; it must not
      // record a retirement that did not happen.
      if (engram.status === 'retired') return true
      refuseLocked(engram)

      const { before, after } = countForget(engram, options?.force, reason, this._now())
      if (after === 0) {
        // Cancel any pending outbox push: a retired engram must not be
        // resurrected on the remote by a queued flush. Strip _outbox now so
        // flushOutbox() never attempts to push this engram.
        if ((engram as any).structured_data?._outbox) {
          const sd = { ...((engram as any).structured_data as Record<string, unknown>) }
          // A send nobody heard back from may be on the server: that copy goes too.
          withdrawSent(sd, sd._outbox as QueuedWrite, this._now().toISOString())
          delete sd._outbox
          ;(engram as any).structured_data = Object.keys(sd).length > 0 ? sd : undefined
        }
      }

      // Incremental write: retirement is a status flip on one row. The engram
      // is soft-retired in place, never deleted, so this is an update, not a
      // removal.
      await this._updateEngrams(engrams, [engram])
      await this._syncIndex()
      told?.(after === 0 ? 'forget' : 'update', engram)
      logForget(before, after)
      return true
    })

    if (foundInPrimary) return { warnings }

    // Check stores for namespaced IDs, with the same write-count decrement as
    // the primary store.
    const storeInfo = await this._findEngramStore(id)
    if (storeInfo && storeInfo.path !== this.paths.engrams) {
      if (storeInfo.readonly) {
        throw new Error('Cannot retire engram from readonly store')
      }
      // Under the SECONDARY store's own lock, with the load INSIDE it.
      //
      // `_writeEngrams` replaces the whole file, so an unlocked read-modify-write
      // would let two processes retiring different engrams in one team store
      // delete every engram the other had added in between. Loading first and
      // locking only the write leaves the same race, just narrower.
      //
      // Keyed on `storeInfo.path`, which the guard above proves is not
      // `this.paths.engrams`, so this cannot deadlock against a primary lock.
      const handled = await this._withStoreLock(storeInfo.path, async () => {
        const storeEngrams = await this._storeAt(storeInfo.path).load()
        const engram = storeEngrams.find(e => e.id === storeInfo.originalId)
        if (!engram) return false
        // Already retired: nothing to do, as in the primary store.
        if (engram.status === 'retired') return true
        refuseLocked(engram)
        const { before, after } = countForget(engram, options?.force, reason, this._now())
        await this._writeEngrams(storeInfo.path, storeEngrams)
        await this._syncIndex()
        told?.(after === 0 ? 'forget' : 'update', { ...engram, id, _storeScope: this.config.stores?.find(s => s.path === storeInfo.path)?.scope } as Engram)
        logForget(before, after, { routed_to: 'secondary-store' })
        return true
      })
      // Not found in the secondary store: fall through to the remote search.
      if (handled) return { warnings }
    }

    // Check remote stores: the engram may live on an enterprise server.
    //
    // An explicit LOCAL-family scope (`primary`, `local`, `global`,
    // `project:*`) is a local-only request. Falling through to the remote walk
    // would retire a remote engram the caller just said they did not mean. The
    // predicate is shared with `feedback` so the two cannot drift.
    // Stores are passed, so a `project:*` scope a URL store claims EXACTLY (the
    // resolver) is NOT local-only and reaches it; one a store only contains
    // stays local, as its writes do. An explicit scope the resolver keeps local
    // (a path store, or the local store a personal scope selects) is local too.
    if (targetScope && (isLocalOnlyScope(targetScope, this.config.stores ?? [])
      || resolveScopeTarget(targetScope, this.config.stores ?? []).kind === 'local')) {
      throw new Error(
        `Engram not found in the local store: ${id} (scope: "${targetScope}"). `
        + `That scope names a local target, so no remote store was searched. `
        + `Omit scope to search everywhere, or pass the remote scope to target it directly.`,
      )
    }

    // Strip store prefix before querying remote.
    let refusedBy: string | null = null
    /** Stores this walk could not reach, so "not found" cannot claim absence
     *  it never verified. Recorded, NOT thrown on: a degraded fleet must not
     *  stop a retire. */
    const unreachedStores: string[] = []
    // Deferred throw for unreachable stores whose prefix matched the id.
    // storePrefix() is a lossy 3-char derivation: two distinct scopes can produce
    // the same prefix, so a prefix match does not prove this store is the unique
    // owner. Throwing immediately would abort the walk and prevent a later
    // reachable store (same prefix, actual owner) from retiring the engram.
    // Record and defer: fire only after the walk completes without a retirement.
    const unreachedNamed: string[] = []
    for (const entry of (this.config.stores ?? [])) {
      if (!entry.url) continue
      // Remote-only mode: a personal or non-team url store is out of reach.
      if (this._remoteOnly && !this._remoteOnlyWalkAllows(entry.scope, options?.scope)) continue
      // An explicit scope names its store exactly: the walk never
      // retires a row of a store that does not claim that scope.
      if (targetScope && entry.scope !== targetScope) continue
      const serverId = this._stripRemotePrefix(id, entry.scope)
      // A bare id names no store: one this folder sends nothing to on its own is not asked.
      if (!targetScope && serverId === id && this._withholdsServer(entry.url)) continue
      if (entry.readonly === true) {
        // Check if the engram exists here before throwing, so readonly
        // errors are specific ("cannot retire from readonly") not generic.
        const roDriver = this._getRemoteDriver({ url: entry.url, token: entry.token, scope: entry.scope })
        const roFound = await roDriver.getById(serverId)
        if (roFound && this._rowInStore(roFound, entry)) throw new Error('Cannot retire engram from readonly store')
        continue
      }
      const driver = this._getRemoteDriver({ url: entry.url, token: entry.token, scope: entry.scope })
      // The team store's host may also hold personal rows under the same token:
      // act on a bare id only when its row there is in a team scope.
      if (this._remoteOnly && !(await this._remoteRowOwnedByTeam(driver, this._stripRemotePrefix(id, entry.scope)))) continue
      // Tri-state ownership: `getById` cannot tell "absent" from "did not
      // answer", and an unreachable remote must not be claimed absent.
      // Bare IDs: the walk CONTINUES on `unknown` (a degraded fleet must not stop
      // a retire); the store is recorded for the final message. Namespaced IDs:
      // prefixes are lossy, so record the error and fire it only if the walk
      // ends without a retirement. A driver without `probeById` stays two-state.
      const ownership: 'owned' | 'absent' | 'unknown' = driver.probeById
        // Bounded like the collision probe.
        ? await driver.probeById(serverId, { signal: AbortSignal.timeout(REMOTE_PROBE_TIMEOUT_MS) })
        : ((await driver.getById(serverId)) ? 'owned' : 'absent')
      if (ownership === 'unknown') {
        const isNamespaced = id !== serverId
        if (isNamespaced) {
          // Record and continue; do not throw yet.
          unreachedNamed.push(entry.scope ?? entry.url!)
          continue
        }
        unreachedStores.push(entry.scope ?? entry.url!)
        logger.warning(
          `[plur] could not reach "${entry.scope ?? entry.url}" while looking for ${id} — `
          + `it may hold this engram.`,
        )
        continue
      }
      if (ownership === 'absent') continue
      const found = await driver.getById(serverId)
      // Another store's row on the same server is not this store's to retire.
      if (found && !this._rowInStore(found, entry)) continue
      if (found && !targetScope) await this._mayChangeRemoteRow(entry, driver, id, 'retire', found)
      // Remote-only mode: a team store's host can also hold personal rows under
      // the same token; only a row in a team scope is retired from the folder.
      if (found && this._remoteOnly && !this._isDeliverableTeamScope(found.scope)) continue
      if (found) {
        refuseLocked(found)
        const removed = await driver.remove(serverId)
        if (removed) {
          told?.('forget', found)
          this._appendHistory({
            event: 'engram_retired',
            engram_id: id,
            timestamp: this._now().toISOString(),
            data: { reason: reason ?? null, routed_to: 'remote' },
          })
          // A namespaced id names its store: the others do not matter.
          const unreached = serverId !== id ? unreachedNamed : unreachedStores
          if (unreached.length > 0) {
            warnings.push(`Retired in ${entry.scope ?? entry.url}. ${unreached.map(u => `"${u}"`).join(' and ')} could not be reached, so a memory with this id there, if any, was not looked at.`)
          }
          return { warnings }
        }
        // Found it, and the server declined to remove it. Remember where, so
        // the error below can say what actually happened.
        refusedBy = entry.scope ?? 'a remote store'
      }
    }

    // A refused DELETE is not a missing engram and must not be reported as one:
    // a user told their engram does not exist stops looking, and it is still
    // there.
    if (refusedBy) {
      throw new Error(
        `Engram ${id} exists in ${refusedBy} but the server refused to retire it — it was NOT removed. `
        + `Check that the token has delete rights for that scope.`,
      )
    }
    // Sits above "Engram not found" because "cannot reach" is actionable (the
    // engram may exist) while "not found" falsely claims absence.
    if (unreachedNamed.length > 0) {
      throw new Error(
        `Cannot reach ${unreachedNamed.map(u => `"${u}"`).join(' or ')} to retire "${id}" — `
        + `the token may be expired or the server unavailable. `
        + `Retry once access is restored, or pass scope: "${unreachedNamed[0]}" to target that store directly.`,
      )
    }
    // Still "Engram not found" (callers and tests depend on that phrase),
    // but never a bare claim of absence when a store could not be reached.
    throw new Error(
      unreachedStores.length > 0
        ? `Engram not found: ${id} — but ${unreachedStores.length} store(s) could not be reached `
          + `(${unreachedStores.join(', ')}). This is "not found where I could look", not `
          + `"does not exist". Retry, or pass scope explicitly to target a store directly.`
        : `Engram not found: ${id}`,
    )
  },

  async listUploadCandidates(authorizedScopes: string[]): Promise<Array<{ id: string; scope: string; statement: string; proposed: string | null; private?: true }>> {
    this._remoteOnlyRefuseLocalStore('Listing local upload candidates')
    const authorized = new Set(authorizedScopes)
    return (await this._loadCached(this.paths.engrams))
      .filter(row => row.status === 'active' && !hasRestrictedReaders(row) && !(row as any).server_id && !(row as any)._fromRemoteStore && !Plur._isRemoteOnlyQueued(row))
      // `private`: still listed, so the caller can say what it is holding
      // back, but `uploadLocal` sends it only with `includePrivate`.
      .map(row => ({ id: row.id, scope: row.scope, statement: row.statement, proposed: authorized.has(row.scope) ? row.scope : null,
        ...(isStoredPrivate(row) ? { private: true as const } : {}) }))
  },

  async uploadLocal(ids: string[], opts?: { dryRun?: boolean; includePrivate?: boolean }): Promise<{ results: UploadLocalResult[] }> {
    this._assertWritable()
    this._remoteOnlyRefuseLocalStore('Uploading local memories')
    const results = new Map<string, UploadLocalResult>(), selected = new Set<string>()
    const pass = await this._writePass()
    for (const id of new Set(ids)) {
      try {
        await this._withStoreLock(this.paths.engrams, async () => {
          this.reloadConfigIfChanged()
          const corpus = await this._primaryStore.load(), row = corpus.find(e => e.id === id)
          if (!row || row.status !== 'active' || Plur._isRemoteOnlyQueued(row)) throw new Error('No active local upload candidate with this id')
          if ((row as any).server_id) {
            results.set(id, { id, outcome: 'already_on_server', new_id: (row as any).server_id }); return
          }
          // A stored `private` is the user's mark or an older version's
          // default; either way it is not sent unless this call says so.
          // Decided before anything else about the row, and nothing is
          // written: a pending delivery it may carry stays held by the flush.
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
          const left = unsentContent(this._withoutExtensionSlots(row))
          if (left.length > 0) {
            results.set(id, { id, outcome: 'failed', error: `Not sent: a team server does not take this part of it: ${left.join(', ')}. It stays here.`, ...(opts?.dryRun ? { dry_run: true as const } : {}) }); return
          }
          const entry = this._remoteWriteEntry(row.scope)
          if (!entry) throw new Error('This memory has no unambiguous writable server destination')
          const sd = { ...((row as any).structured_data ?? {}) }, pending = sd._outbox
          if (pending && (pending.target_scope !== row.scope || normalizeEndpointUrl(pending.target_url) !== normalizeEndpointUrl(entry.url!))) {
            throw new Error('This memory is queued for a different destination; resolve its queue first')
          }
          const fields = this._engramContextFields(row)
          const hits = this._offendingHitsForScope(fields ? `${row.statement}\n${JSON.stringify(fields)}` : row.statement, row.scope)
          if (hits.length) {
            results.set(id, { id, outcome: 'demoted_secret', ...(opts?.dryRun ? { dry_run: true as const } : {}) })
            if (!opts?.dryRun) {
              sd._demoted = { from: row.scope, to: 'local', patterns: [...new Set(hits.map(h => h.pattern))] }
              delete sd._outbox; row.scope = 'local'; row.visibility = 'private'; (row as any).structured_data = sd
              await this._updateEngrams(corpus, [row]); await this._syncIndex()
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
          sd._outbox = pending ?? { target_url: entry.url!, target_scope: row.scope, queued_at: new Date().toISOString(),
            last_attempt: '', attempt_count: 0, last_error: '', idempotency_key: randomUUID() }
          ;(row as any).structured_data = sd
          // The caller chose to share it: the private mark comes off the row
          // in the same write that queues it, so the copy the server gets and
          // the row here agree, and the flush (which holds a stored-private
          // row) delivers it.
          if (storedPrivate) delete (row as any).visibility
          await this._updateEngrams(corpus, [row]); selected.add(id)
        })
      } catch {
        results.set(id, { id, outcome: 'failed', error: 'Could not prepare this memory; check the local store and its writable server destination' })
      }
    }
    if (selected.size) {
      let remaining: Engram[]
      try {
        await this._runOutboxFlush({ force: true }, { ids: selected, results })
        remaining = await this._primaryStore.load()
      }
      catch {
        // A server may have accepted a row before local merge-back failed.
        // Retain its receipt id and report the incomplete operation honestly.
        for (const id of selected) results.set(id, { ...results.get(id), id, outcome: 'failed',
          error: 'Upload could not finish local bookkeeping; inspect the outbox before retrying' })
        return { results: [...new Set(ids)].map(id => results.get(id)!) }
      }
      for (const id of selected) {
        const row = remaining.find(e => e.id === id), sd = (row as any)?.structured_data
        if (results.has(id)) {
          if (row) results.set(id, { ...results.get(id)!, outcome: 'failed',
            error: 'The local memory changed during delivery; its accepted server copy is being reconciled through the outbox' })
          continue
        }
        if (sd?._demoted && !sd._outbox) results.set(id, { id, outcome: 'demoted_secret' })
        else if (sd?._outbox) results.set(id, { id, outcome: classifyOutboxFailure(sd._outbox).state === 'needs_action' ? 'failed' : 'queued' })
        else results.set(id, { id, outcome: 'failed', error: 'Delivery was not confirmed; the local row changed during upload' })
      }
    }
    return { results: [...new Set(ids)].map(id => results.get(id)!) }
  },

  async rescope(idOrIds: string | string[], targetScope: string, options?: RescopeOptions): Promise<{ results: RescopeResult[]; success: boolean }> {
    // Public mutator: both routes mutate (the remote push retires the local
    // source, the local route rewrites scope in place), so gate before any
    // routing, like every other mutator.
    this._assertWritable()
    const ids = Array.isArray(idOrIds) ? idOrIds : [idOrIds]
    if (ids.length === 0) throw new TypeError('plur.rescope: provide at least one engram id')
    if (typeof targetScope !== 'string' || targetScope.trim() === '') {
      throw new TypeError('plur.rescope: target scope must be a non-empty string')
    }
    const target = targetScope.trim()
    // Pick up out-of-process config edits so a store registered after
    // startup is a valid target without a restart (mirrors _resolveUnscopedScope).
    this.reloadConfigIfChanged()
    // Remote-only mode. Bound: only team rows move, and only to a team scope
    // the user can write. Bound or not: a save queued from a remote-only folder
    // is delivered or forgotten, never moved (a move retires or rewrites a
    // local row, which would keep a copy here).
    {
      const primary = await this._loadCached(this.paths.engrams)
      for (const id of ids) {
        const row = primary.find(e => e.id === id)
        if (row && Plur._isRemoteOnlyQueued(row)) throw this._queuedStaysRemote(row)
        if (this._remoteOnly && row) throw this._remoteOnlyError('local-row', target, 'Rescoping')
      }
      if (this._remoteOnly && (!isSharedScope(target) || !this._isRemoteWriteScope(target))) {
        throw this._remoteOnlyError(isSharedScope(target) ? 'local-only-scope' : 'personal-scope', target)
      }
    }

    // --- Resolve the target route ONCE, before touching any engram, so an
    // invalid target fails the whole batch early. ---
    const { route, remoteDriver } = this._rescopeRoute(target)

    const opts = { dryRun: options?.dry_run === true, keepLocal: options?.keep_local === true, includePrivate: options?.include_private === true, ownerConfirmed: options?.ownerConfirmed === true }
    // First everything that leaves the machine, one engram at a time; then one
    // locked write for every local change (each write rewrites the whole store).
    // Before that, the keys of what is about to be sent are recorded (move-record.ts).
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
      // Not sent after all: its record goes. One of an earlier move, whose
      // outcome is still unknown, stays unless this one ended it.
      if (send && ('change' in r ? !r.sent : !send.again)) forgetMove(this.paths.root, id, [send.key])
    }
    return await this._finishRescope(results)
  },

  async _recordMoves(ids: string[], target: string, url: string, opts: { keepLocal: boolean; includePrivate: boolean }): Promise<Map<string, MoveSend & { again?: boolean; unsettled?: boolean }>> {
    const sends = new Map<string, MoveSend & { again?: boolean; unsettled?: boolean }>()
    const rows = (await this._loadCached(this.paths.engrams)).filter(e => ids.includes(e.id) && e.status !== 'retired' && e.scope !== target)
    const replaced = new Map<string, MoveSend[]>()
    const record = (edit: Parameters<typeof editMoves>[1]): void => {
      try { editMoves(this.paths.root, edit) } catch (err) { throw new Error(`Nothing was sent: the move could not be recorded. ${(err as Error).message}`) }
    }
    if (rows.length > 0) record(moves => {
      for (const row of rows) {
        const stays = staysHere(row)
        if (stays && !(opts.includePrivate && stays.why === 'private')) continue
        const content = textHash(movedContent(row))
        const known = moves[row.id] ?? []
        const same = known.find(m => m.scope === target && sameServer(m.url, url) && m.content === content && m.from === row.scope)
        const { keep: _keep, ...before } = same ?? {} as Partial<MoveSend>
        const send: MoveSend = { ...(same ? before as MoveSend : { url, scope: target, key: randomUUID(), text: textHash(row.statement), content, from: row.scope }), at: this._now().toISOString(), pid: process.pid, ...(opts.keepLocal ? { keep: true as const } : {}), ...(stays ? { opted: true as const } : {}) }
        // An earlier version sent there is replaced; after a move, so is a copy sent elsewhere.
        const old = known.filter(m => m !== same && (!opts.keepLocal || m.scope === target))
        if (old.length > 0) replaced.set(row.id, old)
        moves[row.id] = [...known.filter(m => m !== same), send]
        // A copy there that is to be removed: the server could answer with that one.
        const unsettled = removalPending(row, target) || old.some(m => m.scope === target)
        sends.set(row.id, { ...send, again: same !== undefined, unsettled })
      }
    })
    if (replaced.size > 0) {
      await this._withStoreLock(this.paths.engrams, async () => {
        const fresh = await this._loadTargeted([...replaced.keys()])
        const changed = fresh.filter(e => replaced.has(e.id))
        for (const row of changed) removeSent(row, replaced.get(row.id)!, this._now().toISOString())
        await this._updateEngrams(fresh, changed)
      })
      for (const [id, old] of replaced) forgetMove(this.paths.root, id, old.map(m => m.key))
    }
    return sends
  },

  async _finishRescope(pending: Array<RescopeResult | RescopeStep>): Promise<{ results: RescopeResult[]; success: boolean }> {
    const steps = pending.filter((r): r is RescopeStep => 'change' in r)
    const changed = new Set<RescopeStep>()
    let failed: Error | undefined
    let retired: string[] = []
    if (steps.length > 0) {
      try {
        await this._withStoreLock(this.paths.engrams, async () => {
          // Targeted read: only the rows being moved.
          const fresh = await this._loadTargeted(steps.map(s => s.id))
          for (const step of steps) {
            const at = fresh.findIndex(e => e.id === step.id)
            if (at === -1) continue
            if (step.after !== undefined && ![...changed].some(s => s.id === step.after)) continue
            // On a copy: a change refused half-way leaves the row as it is.
            const row = structuredClone(fresh[at])
            if (!(await step.change(row))) continue
            fresh[at] = row
            changed.add(step)
          }
          if (changed.size === 0) return
          await this._updateEngrams(fresh, fresh.filter(e => [...changed].some(s => s.id === e.id)))
          retired = fresh.filter(e => e.status === 'retired' && [...changed].some(s => s.id === e.id)).map(e => e.id)
          await this._syncIndex()
        })
      } catch (err) {
        failed = err as Error
        changed.clear()
      }
    }
    const results = pending.map(r => 'change' in r ? r.done(changed.has(r), failed) : r)
    if (retired.length > 0) for (const message of this._dropQuotes(retired)) logger.warning(`[plur] rescope: ${message}`)
    return { results, success: results.every(r => r.status !== 'error') }
  },

  async _rescopeOne(id: string, target: string, route: 'remote' | 'local', remoteDriver: RemoteStore | null, opts: { dryRun: boolean; keepLocal: boolean; includePrivate: boolean; ownerConfirmed: boolean }, moved: MovedInBatch[], send?: MoveSend): Promise<RescopeResult | RescopeStep> {
    const action = route === 'remote' ? ('remote_push' as const) : ('local_rewrite' as const)
    // The source must live in the local primary store: that is where stranded
    // The source must live in the local primary store: that is where stranded
    // wrong-scope engrams sit, and the only place this client can atomically
    // retire from. A namespaced secondary/remote row gets a pointed error
    // instead of a half-move.
    const engrams = await this._loadCached(this.paths.engrams)
    const source = engrams.find(e => e.id === id)
    if (!source) {
      const elsewhere = await this.rowForChange(id)
      return {
        id, status: 'error', action,
        error: elsewhere
          ? `Engram ${id} lives in a secondary/remote store (scope ${elsewhere.scope}) — rescope supports engrams in the local primary store`
          : `Engram not found: ${id}`,
      }
    }
    if (source.status === 'retired') {
      return { id, status: 'error', action, from_scope: source.scope, error: `Cannot rescope retired engram ${id}` }
    }
    if (source.scope === target || moved.some(m => m.id === id)) {
      return { id, status: 'noop', action, from_scope: source.scope, to_scope: target, new_id: id }
    }
    // A locked memory moves only with the owner's confirmation. A pushed copy
    // that leaves the original in place changes nothing about it.
    const lockedRefusal = (row: Engram): RescopeResult | null => {
      if (opts.ownerConfirmed || !isOwnerLocked(row) || (route === 'remote' && opts.keepLocal)) return null
      const error = lockedMemoryError(id, 'moving it to another scope', ['rescope', id, '--to', { scope: target }],
        this.paths.root, 'plur rescope <id> --to <scope>').message
      return { id, status: 'error', action, from_scope: row.scope, to_scope: target, refused_locked: true, error }
    }
    {
      const refused = lockedRefusal(source)
      if (refused) return refused
    }

    // Sensitivity guard: a target where content can leave the machine or be
    // Sensitivity guard: a target where content can leave the machine or be
    // read by others re-scans the FULL content (statement + context fields,
    // the same surface as _guardExplicitUpdate). Explicit rescope BLOCKS on a
    // hit: no silent demote.
    const ctx = this._engramContextFields(source)
    const scanText = ctx ? `${source.statement}\n${JSON.stringify(ctx)}` : source.statement
    const offending = this._offendingHitsForScope(scanText, target)
    if (offending.length > 0) {
      const patterns = [...new Set(offending.map(h => h.pattern))].join(', ')
      return {
        id, status: 'error', action, from_scope: source.scope, to_scope: target,
        error: `Blocked: sensitive content (${patterns}) must not reach shared scope "${target}". `
          + `Remove the sensitive material (or allow the category via the scope's sensitivity policy) and retry.`,
      }
    }

    // A stored `private` does not go to a server on a move either: it is the
    // user's mark, or the default an earlier version wrote on every row, and
    // nothing on the row tells them apart. Refused before the dedup check, so
    // a private row is not retired against a server copy without the opt-in;
    // a dry run answers the same and changes nothing.
    const stays = route === 'remote' ? staysHere(source) : null
    if (stays?.why === 'readers') {
      return { id, status: 'error', action, from_scope: source.scope, to_scope: target, error: `Not sent: ${id} stays on this machine because ${stays.reason}.` }
    }
    if (stays && !opts.includePrivate) {
      return {
        id, status: 'error', action, from_scope: source.scope, to_scope: target, refused_private: true,
        error: `Not sent: ${id} stays on this machine because ${STORED_PRIVATE_REASON}. `
          + `To send it to "${target}" anyway, repeat with include_private: true (CLI: --include-private).`,
      }
    }

    // The server would have the memory without these parts, and the original
    // would be retired: it stays. A copy (keep_local) loses nothing.
    const left = route === 'remote' && !opts.keepLocal ? unsentContent(this._withoutExtensionSlots(source)) : []
    if (left.length > 0) {
      return { id, status: 'error', action, from_scope: source.scope, to_scope: target,
        error: `Not moved: a team server does not take this part of ${id}: ${left.join(', ')}. It stays here. To send a copy without it and keep this one, repeat with keep_local: true (CLI: --keep-local).` }
    }

    // Dedup on target: identical content already AT the
    // target scope is idempotent success — never a duplicate. _loadAllEngrams
    // sees the primary store plus the cached remote view; for a cold remote
    // cache the server's own content-hash dedup is the backstop.
    const same = sameContent(source.statement)
    const all = await this._loadAllEngrams()
    // A url store's cached row counts only when a write to `target` goes to
    // that url store. When the choice for a personal scope is local, the
    // local copy is kept, as in learn's duplicate check.
    const remoteCounts = this._isRemoteWriteScope(target)
    // The same text is the same memory only if nothing this one says is missing there.
    const lacks = (there: Engram): string[] => lacksContent(there, this._withoutExtensionSlots(source))
    const existing = all.find(e =>
      e.id !== id && e.status === 'active' && same?.(e) === true && e.scope === target && lacks(e).length === 0
      && ((e as any)._fromRemoteStore !== true || remoteCounts))
    const twin = existing ? undefined : moved.find(m => same?.({ statement: m.statement, content_hash: computeContentHash(m.statement) }) === true && lacks(m.row).length === 0)
    if (existing || twin) {
      const targetId = twin?.newId ?? ((existing as any)._originalId as string | undefined) ?? existing!.id
      // The server id handed back is now this machine's knowledge of a server
      // engram: record it, or a later 401 forget of an unrelated local engram
      // with that bare id would not be refused.
      if ((existing as any)?._fromRemoteStore === true) this._noteSeenOnServer([{ id: targetId, scope: target }])
      const retire = route === 'local' || !opts.keepLocal
      const deduped: RescopeResult = {
        id, status: 'deduped', action, from_scope: source.scope, to_scope: target,
        new_id: targetId,
        ...(route === 'remote' ? { kept_local: opts.keepLocal } : {}),
        ...(opts.dryRun ? { dry_run: true } : {}),
      }
      if (opts.dryRun || !retire) return deduped
      const step = this._retireRescopedSource(id, target, targetId, error => error
        ? { ...deduped, status: 'error', error: `The same text is already at "${target}" (${targetId}), but the local copy could not be retired: ${error.message}` }
        : deduped, textHash(movedContent(source)))
      if (!twin || route === 'remote') return step
      return {
        ...step, after: twin.id,
        done: (landed, error) => landed || error ? step.done(landed, error)
          : { ...deduped, status: 'error', error: `${twin.id}, which has the same text, was not moved, so ${id} was left as it is.` },
      }
    }

    if (opts.dryRun) {
      // A dry run has to disclose the queued delivery too, or it does not
      // describe what the real call would do.
      const pendingOutbox = route === 'local'
        ? ((source as any).structured_data?._outbox as { target_url?: string; target_scope?: string } | undefined)
        : undefined
      return {
        id, status: 'rescoped', action, from_scope: source.scope, to_scope: target,
        ...(route === 'remote' ? { kept_local: opts.keepLocal } : { new_id: id }),
        ...(pendingOutbox?.target_url
          ? { cancelled_outbox: {
              target_url: pendingOutbox.target_url,
              target_scope: pendingOutbox.target_scope ?? source.scope,
            } }
          : {}),
        dry_run: true,
      }
    }

    const now = this._now().toISOString()
    const pass = await this._writePass()
    /** A move is asked about as the memory in its new scope; a hold counts as a no. */
    const refusal = async (moved: Engram): Promise<RescopeResult | null> => {
      try { await pass?.ask('update', moved, { hold: false }) } catch (err) {
        if (!(err instanceof ExtensionRefusedError)) throw err
        return { id, status: 'error', action, from_scope: source.scope, to_scope: target, error: err.message }
      }
      return null
    }
    if (route === 'remote') {
      // Build the pushed copy: scope rewritten, provenance in `source` (rides
      // the wire; see appendAndGetServerId) and in structured_data, with
      // PLUR-internal bookkeeping keys (_outbox, _routed, …) stripped.
      const provenance = `rescoped from ${id} (${source.scope})`
      const copy: Engram = {
        ...source,
        scope: target,
        source: source.source ? `${source.source} — ${provenance}` : provenance,
      }
      // Reached with a stored-private source only under `include_private`:
      // the copy that leaves is no longer marked private.
      if (isStoredPrivate(copy)) delete (copy as { visibility?: unknown }).visibility
      const sd = (source as any).structured_data
      const cleanSd = sd && typeof sd === 'object' && !Array.isArray(sd)
        ? Object.fromEntries(Object.entries(sd as Record<string, unknown>).filter(([k]) => !k.startsWith('_')))
        : {}
      ;(copy as any).structured_data = {
        ...cleanSd,
        _rescoped_from: { id, scope: source.scope, at: now },
      }
      // The checks above read the row a while ago: what it says now counts.
      const withdrawn = (row: Engram | undefined): Stays | null => {
        const now = staysHere(row)
        return now && !(now.why === 'private' && opts.includePrivate) ? now : null
      }
      const notMoved = (): RescopeResult => ({ id, status: 'error', action, from_scope: source.scope, to_scope: target, refused_private: true,
        error: `Not moved: ${id} was marked private, or given named readers, while it was being moved, so it stays on this machine.` })
      if (!send) return notMoved()
      const notMoving = (): void => endMove(this.paths.root, id, send.key)
      let serverId: string
      let maybeTheirs = false
      const refusedBy = await refusal(copy)
      if (refusedBy) return refusedBy
      // The last look before the request: what is sent is the memory as it is now.
      const current = (await this._loadTargeted([id])).find(e => e.id === id)
      if (current && withdrawn(current)) return notMoved()
      if (!current || current.status === 'retired' || current.scope !== source.scope || textHash(movedContent(current)) !== send.content || textHash(movedContent(source)) !== send.content) {
        return { id, status: 'error', action, from_scope: source.scope, to_scope: target,
          error: `Nothing was sent: ${id} was changed, moved or forgotten while it was being moved. Run the move again if you still want it.` }
      }
      const lockedNow = lockedRefusal(current)
      if (lockedNow) return lockedNow
      try {
        const answer = await remoteDriver!.appendAndGetServerId(copy, { idempotencyKey: send.key })
        serverId = answer.id
        maybeTheirs = !!answer.deduplicated && !answer.by_key
        if (serverId) this._noteSeenOnServer([{ id: serverId, scope: target }])
      } catch (err) {
        // Atomic semantics: the push did not land, so the source stays exactly
        // as it was. Deliberately NO outbox fallback: an explicit move reports
        // failure instead of becoming a maybe-later.
        const msg = (err as Error).message
        const failure = classifyRemoteFailure(err)
        // Nobody is moving it any more; what it left is listed in the outbox.
        notMoving()
        if (mayHaveStored(failure)) {
          const unknown: RescopeResult = {
            id, status: 'error', action, from_scope: source.scope, to_scope: target, outcome_unknown: true,
            error: `The server did not answer, so it is not known whether ${id} reached "${target}". It is still here. `
              + 'Run the same move again to settle it; forgetting it or marking it private removes the copy if there is one.',
          }
          return {
            id, sent: true,
            // Withdrawn while the request was under way: a removal settled then proves nothing.
            change: row => {
              if (holdsMove(this.paths.root, id, send.key)) return false
              removeSent(row, [send], this._now().toISOString())
              return true
            },
            done: () => unknown,
          }
        }
        const authHint = isAuthFailure(failure)
          ? ' The store token was refused (401/403) — re-authenticate and retry.'
          : ''
        return {
          id, status: 'error', action, from_scope: source.scope, to_scope: target,
          error: `Remote push failed — source engram left untouched: ${msg}.${authHint}`,
        }
      }
      if (maybeTheirs && !opts.keepLocal) {
        const there = await remoteDriver!.getById(serverId).catch(() => null)
        if (!there) {
          return { id, status: 'error', action, from_scope: source.scope, to_scope: target, new_id: serverId, kept_local: true,
            error: `The server says "${target}" already has this text (${serverId}), but that memory could not be read, so ${id} stays here.` }
        }
        const missing = lacks(there)
        if (missing.length > 0) {
          return { id, status: 'error', action, from_scope: source.scope, to_scope: target, new_id: serverId, kept_local: true,
            error: `"${target}" already has this text (${serverId}), but not all this memory says (${missing.join(', ')}), so ${id} stays here. Add that there, then forget ${id}.` }
        }
      }
      moved.push({ id, statement: source.statement, newId: serverId, row: source })
      const pushed = (): RescopeResult => {
        this._appendHistory({
          event: 'engram_rescoped',
          engram_id: id,
          timestamp: now,
          data: { from_scope: source.scope, to_scope: target, new_id: serverId, routed_to: 'remote', kept_local: opts.keepLocal },
        })
        pass?.committed('update', { ...copy, id: serverId })
        return {
          id, status: 'rescoped', action, from_scope: source.scope, to_scope: target,
          new_id: serverId, kept_local: opts.keepLocal,
        }
      }
      // What the row says now decides: withdrawn meanwhile, it stays and the copy goes.
      const settle = (step: RescopeStep): RescopeStep => {
        let refused: RescopeResult | undefined
        return {
          id, sent: true,
          change: async row => {
            if (row.status !== 'retired' && !withdrawn(row)) return await step.change(row)
            // Another process finished the same move.
            if ((row as any).structured_data?._rescoped?.to_scope === target) return false
            refused = row.status === 'retired'
              ? { id, status: 'error', action, from_scope: source.scope, to_scope: target, new_id: serverId, error: `Not moved: ${id} was forgotten while it was being moved.` } : notMoved()
            const sd = { ...(row as any).structured_data }
            addRemoval(sd, removalOf({ url: send.url, scope: target, id: serverId, key: send.key, text: send.text, maybeTheirs }), this._now().toISOString())
            ;(row as any).structured_data = sd
            return true
          },
          done: (landed, error) => {
            // A store that could not be written keeps the record: moving again settles it.
            // So does an edit made meanwhile: what is at the target is the old version.
            const result = refused && landed ? refused : step.done(landed, error)
            if (!error && (refused || result.status !== 'error')) forgetMove(this.paths.root, id, [send.key])
            else notMoving()
            return result
          },
        }
      }
      if (!opts.keepLocal) {
        // The push LANDED: from here a failure must be reported per id with the
        // server id, not thrown. Throwing would hide that a copy now exists at
        // the target, so a retry would push it again.
        return settle(this._retireRescopedSource(id, target, serverId, error => error
          ? {
            id, status: 'error', action, from_scope: source.scope, to_scope: target, new_id: serverId,
            kept_local: opts.keepLocal,
            error: `Pushed to "${target}" as ${serverId}, but the local source could not be retired: `
              + `${error.message}. Both copies are now active; run the same move again to settle it.`,
          }
          : pushed(), send.content))
      }
      // A kept original the user just chose to share drops its private mark
      // too, so both copies say the same thing. Best effort: the push landed,
      // and a row still marked private only stays more guarded.
      return settle({
        id,
        change: row => {
          if (!isStoredPrivate(row)) return false
          delete (row as { visibility?: unknown }).visibility
          return true
        },
        done: (_landed, error) => {
          if (error) logger.warning(`[plur] ${id} was sent to "${target}" but its local copy could not be updated: ${error.message}`)
          return pushed()
        },
      })
    }

    // Local route: rewrite scope IN PLACE under the store lock, via the same
    // incremental update path as updateEngram's local branch. Id, activation,
    // feedback, relations and history all stay attached to the same row.
    moved.push({ id, statement: source.statement, newId: id, row: source })
    let cancelledOutbox: { target_url: string; target_scope: string } | undefined
    let refusedMove: RescopeResult | null = null
    let movedRow: Engram | undefined
    let lockedMeanwhile: RescopeResult | null = null
    return {
      id,
      change: async t => {
        if (t.status === 'retired') return false
        lockedMeanwhile = lockedRefusal(t)
        if (lockedMeanwhile) return false
        const from = t.scope
        const nextSd = Plur._rewriteScopeInPlace(t, target, now)
        // CANCEL any pending delivery to the store we are moving away from: a
        // queued `_outbox` entry would later deliver to the old store and silently
        // revert the rescope. Dropping is right on this branch only — `route ===
        // 'local'` means the target is not URL-backed; the `remote` branch builds
        // a fresh copy and retires the source, which flushOutbox skips.
        const ob = nextSd._outbox as { target_url?: string; target_scope?: string } | undefined
        if (ob?.target_url) {
          cancelledOutbox = { target_url: ob.target_url, target_scope: ob.target_scope ?? from }
          withdrawSent(nextSd, nextSd._outbox as QueuedWrite, this._now().toISOString())
          delete nextSd._outbox
        }
        ;(t as any).structured_data = nextSd
        refusedMove = await refusal(t)
        if (refusedMove) return false
        movedRow = t
        return true
      },
      done: (landed, error) => {
        if (refusedMove) return refusedMove
        if (lockedMeanwhile) return lockedMeanwhile
        if (!landed) {
          return {
            id, status: 'error', action, from_scope: source.scope, to_scope: target,
            error: error
              ? `The store could not be written, so ${id} was not moved: ${error.message}`
              : `Engram ${id} changed underneath the rescope (retired or removed concurrently) — nothing written`,
          }
        }
        this._appendHistory({
          event: 'engram_rescoped',
          engram_id: id,
          timestamp: now,
          data: {
            from_scope: source.scope, to_scope: target, new_id: id, routed_to: 'local',
            ...(cancelledOutbox ? { cancelled_outbox: cancelledOutbox } : {}),
          },
        })
        if (movedRow) pass?.committed('update', movedRow)
        if (cancelledOutbox) {
          logger.warning(
            `[plur] rescope of ${id} cancelled a pending delivery to ${safeOrigin(cancelledOutbox.target_url)} ` +
            `(scope "${cancelledOutbox.target_scope}"). That queued write would have re-delivered the engram to the ` +
            `store it was moved away from once the host recovered.`,
          )
        }
        return {
          id, status: 'rescoped', action, from_scope: source.scope, to_scope: target, new_id: id,
          ...(cancelledOutbox ? { cancelled_outbox: cancelledOutbox } : {}),
        }
      },
    }
  },

  _retireRescopedSource(id: string, toScope: string, newId: string, result: (error?: Error) => RescopeResult, content: string): RescopeStep {
    const now = this._now().toISOString()
    let edited = false
    let pending = false
    return {
      id,
      change: t => {
        // Gone (compacted) or already retired by a concurrent forget while the
        // push was in flight: nothing to retire here, and history must not
        // record a retirement that did not happen.
        if (t.status === 'retired') return false
        // When in doubt, the original stays: the copy there may be the one to be removed.
        pending = removalPending(t, toScope)
        if (pending) return false
        // Only what was moved is retired.
        edited = textHash(movedContent(t)) !== content
        if (edited) return false
        t.status = 'retired'
        t.updated_at = now
        if (!t.rationale) t.rationale = `Retired: rescoped to ${toScope} as ${newId}`
        const rel = t.relations ?? { broader: [], narrower: [], related: [], conflicts: [], supersedes: [], superseded_by: [] }
        rel.superseded_by = rel.superseded_by ?? []
        if (!rel.superseded_by.includes(newId)) rel.superseded_by.push(newId)
        t.relations = rel
        const tsd = (t as any).structured_data
        ;(t as any).structured_data = {
          ...(tsd && typeof tsd === 'object' && !Array.isArray(tsd) ? tsd : {}),
          _rescoped: { to_scope: toScope, to_id: newId, at: now },
        }
        return true
      },
      done: (landed, error) => {
        if (landed) {
          this._appendHistory({
            event: 'engram_retired',
            engram_id: id,
            timestamp: now,
            data: { reason: `rescoped to ${toScope}`, rescoped_to: newId, routed_to: 'rescope' },
          })
        }
        return result(error ?? (pending ? new Error(copyPending(id, toScope)) : edited ? new Error('it was edited while it was being moved') : undefined))
      },
    }
  },

  _rescopeRoute(target: string): { route: 'remote'; remoteDriver: RemoteStore } | { route: 'local'; remoteDriver: null } {
    const remoteDriver = this._resolveRemoteStoreForScope(target)
    const storeEntry = (this.config.stores ?? []).find(s => s.scope === target)
    // Case-SENSITIVE on purpose, unlike `isSharedScope`'s case-folded prefix
    // test. This is typo protection on an explicit move: the target is written
    // verbatim as the row's scope (never normalised), and every reader matches
    // scopes exactly (`global` in the inject/recall filters, `isScopeWithin`,
    // the store `scope ===` lookups). Folding here would accept `Global` or
    // `Project:app` as local-family and strand the row under a scope no filter
    // recognises as global, while `isSharedScope` classes `Project:app` as
    // SHARED. Refusing it with the "check for typos" error below fails loud.
    // The one scope-name rule (#2003): `user:*` and `agent:*` are personal and
    // learn already writes them here, so a rescope may move a row there too.
    const isLocalFamily = isStorelessScope(target)
    if (remoteDriver) {
      return { route: 'remote', remoteDriver }
    } else if (storeEntry?.url && storeEntry.readonly === true) {
      // Authorization: same rule the learnRouted write path applies: a
      // readonly entry never receives writes. Refuse rather than leave the
      // engram stranded somewhere it can never sync from.
      throw new Error(
        `Cannot rescope to "${target}": the configured store for that scope is readonly for this client. `
        + `Ask for write access or pick another scope.`,
      )
    } else if (isLocalFamily || storeEntry) {
      return { route: 'local', remoteDriver: null }
    } else {
      const configured = (this.config.stores ?? []).map(s => s.scope)
      throw new Error(
        `Cannot rescope to "${target}": no configured store matches that scope. `
        + `Valid targets: ${STORELESS_SCOPE_FAMILIES}`
        + (configured.length ? `, or a configured store scope (${configured.join(', ')})` : '')
        + `. Check for typos — an unmatched shared scope would never reach a team store.`,
      )
    }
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
      if (e.status !== 'active' || e.scope !== 'global' || Plur._isRemoteOnlyQueued(e)) continue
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
      // The planner proposes global rows only; the plan is an editable file,
      // so an item naming another source scope is refused, not trusted.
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
    // Decide per row against a corpus; run once outside the lock (to skip an
    // empty change) and again inside it (authoritative).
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
        if (Plur._isRemoteOnlyQueued(row) || (row as any).structured_data?._outbox) {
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
            const h = (e as any).content_hash as string | undefined
            if (h) byHash.set(h, [...(byHash.get(h) ?? []), e])
          }
        }
        const same = sameContent(row.statement)
        const alike = same ? [computeContentHash(row.statement), legacyContentHash(row.statement)].flatMap(h => byHash!.get(h) ?? []) : []
        const twin = alike.find(e => e.id !== row.id && e.scope === item.to_scope && same!(e))
        if (twin) { no(`an identical engram is already in ${item.to_scope} (${twin.id}); use plur rescope ${item.id} --to ${item.to_scope} to retire this copy`); continue }
        moves.push({ item, row })
      }
      return { moves, why }
    }

    const primary = await this._loadCached(this.paths.engrams)
    const index = new Map(primary.map(e => [e.id, e]))
    const preview = decide(id => index.get(id), () => primary)
    if (preview.moves.length === 0) {
      return { change: null, applied: [], refused: [...refused, ...preview.why] }
    }

    let inLock: ReturnType<typeof decide> = { moves: [], why: [] }
    const change = await this.beginChange('rescope.apply', { plan_created_at: plan.created_at, limit: options.limit ?? null })
      .apply(tx => {
        inLock = decide(id => tx.get(id), () => tx.all())
        for (const { item, row } of inLock.moves) {
          Plur._rewriteScopeInPlace(row, item.to_scope, now)
          tx.put(row)
        }
      })
    const applied = inLock.moves.map(({ item }) => ({ id: item.id, from_scope: item.from_scope, to_scope: item.to_scope }))
    for (const a of applied) {
      this._appendHistory({
        event: 'engram_rescoped', engram_id: a.id, timestamp: now,
        data: { from_scope: a.from_scope, to_scope: a.to_scope, new_id: a.id, routed_to: 'local', change_id: change.id },
      })
    }
    return { change, applied, refused: [...refused, ...inLock.why] }
  },
}
