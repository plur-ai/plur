import { unsentContent } from '../unsent-content.js'
import { staysHere } from '../may-leave.js'
import { closestByWords } from '../fts.js'
import { ExtensionRefusedError } from '../extensions/refused.js'
import { OWN_READ } from './serve-pass.js'
import { extensionWriter, heldBy, heldDraft } from './write-pass.js'
import { isOwnerLocked, lockedMemoryError, type OwnerConfirmedOption } from '../locked.js'
import type { LearnAsyncDeps } from '../learn-async.js'
import { randomUUID } from 'crypto'
import { computeContentHash } from '../content-hash.js'
import { engramIdDatePrefix, generateEngramId, namespaceEngramId } from '../engrams.js'
import { buildTemporal, resolveValidity, type ResolvedValidity } from '../expiry.js'
import { searchTextFrom } from '../fts.js'
import { type GitScopeOutcome } from '../git-origin.js'
import { Plur } from '../index.js'
import { learnContextContent } from '../content-fields.js'
import { isHardPinned } from '../inject.js'
import { logger } from '../logger.js'
import { classifyOutboxFailure, recordedFailureKind } from '../outbox-health.js'
import {
    tokenHealthKey
} from '../remote-recall.js'
import { formatSaveDestination } from '../save-destination.js'
import { hasRestrictedReaders, READERS_STAY_REASON, readersKey } from '../readers.js'
import type { Engram } from '../schemas/engram.js'
import { type ScopeSource } from '../scope-routing.js'
import { isSharedScope } from '../scope-util.js'
import { resolveScopeTarget, urlGroupsForScope } from '../store-resolver.js'
import type { RowsSeen } from './outbox.js'
import { correctsDelivered, freezeBody, holdsMarkedRow, markSend, recordAttempt, textHash, unmarkSend, withdrawUnheard, type QueuedWrite } from '../outbox-write.js'
import { classifyRemoteFailure, FAILURE_POLICY, mayHaveStored } from '../remote-failure.js'
import { DRAFT_CAPABILITY, DraftNotAcceptedError, normalizeEndpointUrl, RemoteAbortedError, RemoteStore, TOKEN_ENV_UNSET_RE, tokenEnvUnsetMessage } from '../store/remote-store.js'
import { autoSummary } from '../summary.js'
import type { TensionPair } from '../tensions.js'
import type {
    LearnAsyncContext,
    LearnAsyncResult,
    LearnBatchResult,
    LearnContext,
    LlmFunction,
    RecallOptions
} from '../types.js'
import { buildAttribution, buildProvenanceBlock, DEFAULT_REMOTE_WRITE_TIMEOUT_MS, relatedIds, TYPE_TO_COGNITIVE, TYPE_TO_MEMORY_CLASS } from './helpers.js'
import { type LearnDelivery, type LearnRoutedOptions, type OutboxReasonCode, type SecondarySupersede } from './types.js'

import { KIND_TO_MEMORY_CLASS, validateLearnStructuredData } from '../enrich.js'
import { buildPinRequest } from '../pin-policy.js'
import { scopeArg } from '../shell.js'
export interface LearnMethods {
  /** Refuse a save that names a locked memory in `supersedes`, unless the owner confirmed it. */
  /** @internal */
  _refuseLockedSupersede(ids: readonly string[], rows: Engram[], options?: OwnerConfirmedOption): void

  learn(statement: string, context?: LearnContext, options?: OwnerConfirmedOption): Promise<Engram>

  /**
   * Async learn returning the canonical engram: server-assigned id for remote-routed writes (the sync `learn()`
   * returns a local placeholder id that forget/feedback cannot use). Local writes delegate to `learn()`; remote
   * writes POST to /api/v1/engrams and throw on failure rather than return a phantom id.
   */
  /**
   * Report the closest existing engrams to a statement — REPORTING ONLY, never suppresses a write (`plur_learn` only
   * has exact content-hash dedup). Never throws: a reporting failure must not affect a write that already happened.
   * @param excludeId engram to omit — pass the just-written id so it does not match itself at 1.0.
   */
  nearDuplicates(statement: string, context?: LearnContext, excludeId?: string): Promise<{ mode: 'cosine' | 'lexical' | 'hash-only'; near_duplicates?: Array<{ id: string; score: number }> }>

  learnRouted(statement: string, context?: LearnContext, options?: LearnRoutedOptions): Promise<Engram>

  /** @internal */
  _learnRouted(statement: string, context?: LearnContext, options?: LearnRoutedOptions): Promise<Engram>

  /**
   * The commit half of `learnRouted`'s remote route: POST, or on failure save
   * locally with an outbox marker. `lockHeld` says whether the caller already
   * holds the primary store lock (a hard-tier write does, so its admission
   * check and its fallback save observe one state); the lock is not reentrant,
   * so the fallback takes it only when the caller does not.
   */
  /** @internal */
  _commitRemoteRouted(localPlaceholder: Engram, remoteDriver: RemoteStore, scope: string, now: string, allEngrams: Engram[], unpersistableHit: Engram | null, lockHeld: boolean, remoteTimeoutMs?: number, attemptedTokenFp?: string): Promise<Engram>

  /**
   * Where a learn result went, with a warning when that is not where a reader would assume: a write to a shared
   * scope with no writable url store for exactly that scope lands in the local primary store (deliberately, but it
   * must not be silent). Pure — no network, no writes; pass the object `learn()` / `learnRouted()` returned.
   * `requestedScope`: if the save landed in a DIFFERENT scope (a recurrence on another engram), the result is `local`
   * for the requested scope and the warning names it. Sensitive-content demotions carry their own warning instead.
   */
  deliveryOf(engram: Engram, requestedScope?: string, folder?: GitScopeOutcome | null): { destination: string; explained?: true; delivery: LearnDelivery; warning?: string; reason?: string; reason_code?: OutboxReasonCode; host?: string; server_id?: string; held_for_review?: true }

  /** @internal */
  _deliveryDetails(engram: Engram, requestedScope?: string): {
    delivery: LearnDelivery
    warning?: string
    /** Only for `outbox`: why it was queued, in plain words, with what to do. */
    reason?: string
    reason_code?: OutboxReasonCode
    /** Only for `remote`: the server that holds it — the normalized endpoint
     *  (no userinfo), as recall's `remote.hosts[].host` names it. Absent when
     *  this process cannot tell. */
    host?: string
    /** Only for a write this process sent: the id of the server's row, as its
     *  dashboard shows it. Recall uses the namespaced form of it. */
    server_id?: string
    /** Only for `remote`: the server holds it for an admin's approval. */
    held_for_review?: true
  }

  /**
   * The id shape read paths hand back: `ENG-{storePrefix(scope)}-…` for remote-backed scopes (core's `learnRouted`
   * still returns the server's own id); unchanged for scopes not backed by a remote store.
   */
  /**
   * Why an outbox engram was queued, from the failure recorded on it. Pure; uses the outbox classifier so this,
   * `plur outbox` and `plur doctor` agree.
   */
  /** @internal */
  _outboxReason(engram: Engram): { reason: string; reason_code: OutboxReasonCode }

  readIdFor(engram: { id: string; scope: string; readers?: unknown; visibility?: unknown }): string

  /**
   * THE engram constructor — the one place the shape of a new engram is written down. Builds without persisting,
   * locking or touching disk: `learn()` sets the minted id; `learnRouted()` gets it from the remote (or mints one for
   * the outbox copy). `validity` is taken when already resolved, derived otherwise.
   */
  /** @internal */
  _buildEngramShape(statement: string, scope: string, context: LearnContext | undefined, now: string, validity?: ResolvedValidity, ancestorsOf?: (id: string) => string[], scopeSource?: ScopeSource): Engram

  /** An automatic replacement on the remote route: a locked target is left alone and the new memory waits as a draft; one that could not be read is only linked. */
  /** @internal */
  _spareLocked(context: LearnContext, driver: RemoteStore, scope: string): Promise<LearnContext>

  /** Does this server say it takes drafts? One that cannot be asked in time does not. */
  /** @internal */
  _takesDrafts(driver: RemoteStore | null, timeoutMs?: number): Promise<boolean>

  /** A held save in a folder that keeps nothing on this machine: there is nowhere to hold it. */
  /** @internal */
  _heldNeedsLocalStore(extension: string): ExtensionRefusedError

  /** Build deps for learn-async module. */
  /** @internal */
  _learnAsyncDeps(): Promise<LearnAsyncDeps>

  /** @internal */
  _learnAsyncDepsAll(): Promise<LearnAsyncDeps>

  /** Async learn with LLM-driven deduplication. */
  learnAsync(statement: string, context?: LearnAsyncContext): Promise<LearnAsyncResult>

  /** Batch learn with LLM dedup. LLM calls are capped (default 50) to bound bulk-import cost. */
  learnBatch(statements: Array<{ statement: string; context?: LearnAsyncContext }>, llm?: LlmFunction, opts?: { maxLlmCalls?: number }): Promise<LearnBatchResult>
}

export const learnMethods: LearnMethods & ThisType<Plur> = {
  _refuseLockedSupersede(ids: readonly string[], rows: Engram[], options?: OwnerConfirmedOption): void {
    if (options?.ownerConfirmed === true) return
    for (const id of ids) {
      if (!rows.some(e => e.id === id && isOwnerLocked(e))) continue
      throw lockedMemoryError(id, 'replacing it with a new memory', ['learn', { placeholder: '<statement>' }, '--supersedes', id],
        this.paths.root, 'plur learn <statement> --supersedes <id>')
    }
  },

  async learn(statement: string, context?: LearnContext, options?: OwnerConfirmedOption): Promise<Engram> {
    this._assertWritable()
    context = this._withRuntimeAttribution(context)
    // The write gate runs first; an extension's write hook attaches after it and sees normalised text.
    ;({ statement, context } = this._validateLearnInput('learn', statement, context))
    const guarded = await this._guardSensitiveScope(statement, context)
    this._refuseScopeConflict(guarded.scope)
    context = guarded.context
    // Resolve the validity window up-front (pure) so malformed
    // valid_from/valid_until fail fast — even when the write would dedup
    // into an existing engram below.
    const validity = resolveValidity(statement, context)
    const pass = await this._writePass(context)
    // A draft goes only to a server that takes drafts. Asked before the lock.
    if (context?.commitment === 'draft' && context.visibility !== 'private') await this._takesDrafts(this._resolveRemoteStoreForScope(guarded.scope))

    return await this._withStoreLock(this.paths.engrams, async () => {
      const scope = guarded.scope
      const ps = this._primaryStore
      // Delegate only if the store can answer BOTH derived facts (dedup in scope, next id) AND take every write
      // `learn()` performs as a row operation. Each member is load-bearing: the fallbacks turn "the corpus in hand"
      // into a whole-corpus `save()`, so a targeted read without targeted writes would full-replace the corpus with a
      // one-row stand-in. Never in remote-only mode (the store's hash lookup would answer from personal rows).
      const canDelegate = this._learnCanDelegate() && !this._remoteOnly
      // The primary corpus, or an empty stand-in when nothing below will read
      // or rewrite it. Safe ONLY under `canDelegate` — see above.
      const engrams = canDelegate ? [] : await ps.load()
      // Secondary stores and packs are NOT the primary corpus. They are small,
      // separately loaded, and no seam speaks for them, so they are scanned in
      // memory in both modes; only the primary half moves into the store.
      const allEngrams = this._remoteOnly
        ? await this._writeDedupCorpus(scope)
        : canDelegate
          ? await this._loadSecondaryAndPacks()
          : await this._loadAllEngrams()

      if (context?.supersedes?.length && !context.supersedes_unless_locked) {
        const own = canDelegate ? await ps.loadByIds!(context.supersedes) : engrams
        this._refuseLockedSupersede(context.supersedes, [...own, ...allEngrams], options)
      }

      // Content hash fast-path dedup (scope-aware). On dedup hit, mutate:
      // increment write_count, append source.
      //
      // The store is asked first, matching the corpus order it replaces
      // (`_loadAllEngrams` puts primary rows ahead of secondary ones, so a
      // primary match wins).
      // Unhashable statements skip the store lookup entirely — the
      // delegated query has the same collapse the in-memory scan does, and
      // this is the branch a Postgres/PGLite install takes.
      const readers = this._readersKeyOf(context)
      const { primaryHashMatch, hashMatch, foreign: sameScopeForeign } =
        await this._learnHashMatch(statement, scope, canDelegate, allEngrams, readers)
      if (hashMatch && !this._incomingCarriesNewContent(hashMatch, context)) {
        // `hashMatch` is a row the writer can persist (primary, a
        // writable secondary store, or the writable remote of this very
        // scope); a pack / readonly / other-remote match never gets here.
        // The store-served hit is a freshly-read row under this same lock, so
        // it is the corpus in hand for exactly one row.
        const corpusInHand = primaryHashMatch ? [primaryHashMatch] : engrams
        return await this._recordDuplicate(hashMatch, corpusInHand, scope, context, statement)
      }

      // Cross-scope recurrence (same statement, other scope) graduates the existing engram toward 'global' + 'locked'
      // instead of creating a duplicate. Under `canDelegate` the primary store is deliberately skipped: its
      // `findActiveByContentHash` is scope-bound so scopes stay a permission boundary (see
      // `PrimaryStore.findActiveByContentHash`). Only a hit the writer can persist graduates; pack, readonly or
      // remote-cache hits fall through to a new row, noted in history.
      const inferred = context?.claim_class === 'inferred'
      // An extension repeating a memory is no evidence for it: nothing is credited or widened.
      const writer = extensionWriter(this)
      // A memory with named readers neither credits nor is credited by anyone else's.
      const match = readers ? { hit: null, foreign: null } : await this._crossScopeMatch(statement, allEngrams, scope, { inferred, heldBack: this._heldBack(context) })
      const cross = writer ? { hit: null, foreign: null } : match
      if (cross.hit && inferred) return cross.hit
      // `engrams` is empty under delegation, so `_recordCrossScopeRecurrence`
      // takes its secondary-store branch — which is where every match it can
      // still see actually lives.
      if (cross.hit && !this._isTeamValidation(scope, cross.hit)) {
        return await this._recordCrossScopeRecurrence(cross.hit, engrams, scope, context)
      }
      // A shared save credits the engram it matched — personal, global or
      // another team's — and then falls through to write its
      // own team copy below.
      if (cross.hit) await this._recordCrossScopeRecurrence(cross.hit, engrams, scope, context)
      const unpersistableHit = sameScopeForeign ?? cross.foreign

      // A supersede proposed by the duplicate checker never lands on a locked memory — checked here under the store
      // lock; the new memory is then saved as a DRAFT in this same write, so it is never deliverable even after a
      // crash. Each target is checked in its own store: a writable secondary keeps the supersede (reverse edge via
      // `_landSecondarySupersedes`); a store that cannot take the edge (readonly, pack, remote cache) gets a link.
      let secondarySupersedes: SecondarySupersede[] = []
      if (context?.supersedes_unless_locked && context.supersedes?.length) {
        const wanted = context.supersedes
        const primaryRows = canDelegate ? await ps.loadByIds!(wanted) : engrams
        const keep: string[] = []
        const linkOnly: string[] = []
        let lockedSeen = false
        for (const t of wanted) {
          const p = primaryRows.find(e => e.id === t)
          if (p) {
            if (p.commitment === 'locked') lockedSeen = true
            else keep.push(t)
            continue
          }
          const seen = allEngrams.find(e => e.id === t) as (Engram & { _storeScope?: string; _pack?: string }) | undefined
          const info = seen && !seen._pack && typeof seen._storeScope === 'string'
            ? await this._findEngramStore(t, seen._storeScope)
            : null
          if (info && info.path !== this.paths.engrams) {
            // The target's own store, read fresh rather than from the cache.
            const row = (await this._storeAt(info.path).load()).find(e => e.id === info.originalId)
            if (row?.commitment === 'locked') { lockedSeen = true; continue }
            if (row && row.status === 'active' && !info.readonly && !this._readonly) {
              keep.push(t)
              secondarySupersedes.push({ id: t, path: info.path, originalId: info.originalId })
              continue
            }
          } else if (seen?.commitment === 'locked') {
            lockedSeen = true
            continue
          }
          linkOnly.push(t)
        }
        if (keep.length !== wanted.length) {
          context = {
            ...context,
            supersedes: keep,
            ...(linkOnly.length ? { related: [...new Set([...(context.related ?? []), ...linkOnly])] } : {}),
            ...(lockedSeen ? { commitment: 'draft' as const } : {}),
          }
        }
      }

      const id = canDelegate
        ? await ps.nextEngramId!(engramIdDatePrefix(this._now()))
        // remote-only: `allEngrams` leaves out most of the primary store, whose
        // ids a queued (outbox) row must still not collide with.
        : generateEngramId([...engrams, ...allEngrams], await this._idsInUse(), this._now())
      // Claim it in-process immediately. The history record is written
      // later and best-effort; without this, two writes in the same tick — or
      // one whose history append fails — could both take the same suffix.
      this._rememberMintedId(id)
      const now = this._now().toISOString()
      // One constructor for every write path: `_buildEngramShape` is what the
      // remote route posts, so a field added there is a field added here.
      let engram: Engram = {
        ...this._buildEngramShape(statement, scope, context, now, validity, id => this._ancestorsOf(engrams, id), guarded.scopeSource),
        id,
      }
      // Hard-tier cap: AFTER dedup (a re-learn that folds into an existing
      // engram creates no row and must not be charged), on the engram as it
      // will be committed, and inside the lock the write commits under.
      await this._assertHardTierFits(engram)

      // Stamp the demotion marker so the plur_learn MCP
      // response can tell the agent its engram was held back from the shared scope
      // it asked for. Set only on a direct learn() whose own guard demoted.
      if (guarded.demotion) {
        ;(engram as any).structured_data = {
          ...((engram as any).structured_data ?? {}),
          _demoted: guarded.demotion,
        }
      }

      // Stamp the auto-route marker so the plur_learn MCP
      // response can tell the agent its genuinely-unscoped write was routed to a
      // covers-matched scope by suggestScope (not chosen by the caller).
      // Mirrors _demoted; both can be present when an auto-routed shared scope
      // was then demoted for sensitive content.
      if (guarded.routed) {
        ;(engram as any).structured_data = {
          ...((engram as any).structured_data ?? {}),
          _routed: guarded.routed,
        }
      }
      // A shared scope matched and was refused. Stamped the same
      // way and only when present, so a caller can report what did NOT happen.
      if (guarded.refusedShared) {
        ;(engram as any).structured_data = {
          ...((engram as any).structured_data ?? {}),
          _routeRefused: guarded.refusedShared,
        }
      }

      // Extensions are asked here: after dedup, on the row as it will be
      // stored, and before anything is written. A refusal throws.
      if (writer) engram = heldDraft(engram, writer)
      if (pass) engram = await pass.ask('learn', engram)
      const held = heldBy(engram)

      // supersedes is a graph edge: write the reverse superseded_by edge on targets in the local primary store
      // (best-effort; the tension scanner skips supersedes-linked pairs). Mutated targets are persisted explicitly,
      // since an `append` store would otherwise drop them. Under delegation targets are fetched by id, never skipped.
      const supersededTargets = context?.supersedes?.length
        ? this._writeSupersededByEdges(
            canDelegate ? await ps.loadByIds!(context.supersedes) : engrams,
            context.supersedes,
            id,
          )
        : []

      // Multi-store routing (outbox pattern): if the engram's
      // scope matches a writable remote store, save locally with outbox
      // metadata first (durable from this point), then fire-and-forget the
      // remote push. On success the local copy is removed asynchronously;
      // on failure it stays in the outbox for retry at next session start
      // or plur_sync.
      const remoteDriver = this._resolveRemoteStoreForScope(scope)
      const stays = remoteDriver ? staysHere(engram, remoteDriver.knownCapability(DRAFT_CAPABILITY)) : null
      if (stays && stays.why !== 'draft') {
        // Private engrams stay local — sending to a shared remote contradicts
        // the "only I see this" semantics.
        logger.warning(`[plur:learn] ${readers ? `engram not sent to the team server: ${READERS_STAY_REASON}` : 'private engram not routed to remote'} (scope=${scope}), writing locally`)
      } else if (remoteDriver && stays) {
        // A team save that waits for review stays here, unqueued, until it is
        // approved. Where nothing may stay here, it cannot be held.
        if (this._remoteOnly) throw held ? this._heldNeedsLocalStore(held) : new DraftNotAcceptedError(engram.id, remoteDriver.endpointUrl)
        ;(engram as any).structured_data = { ...((engram as any).structured_data ?? {}), _awaitsReview: { scope } }
      } else if (remoteDriver) {
        // Defensive lookup, for config drift between resolver-time and
        // outbox-time. The target is the resolver's own writable entry, so it
        // is the server the router dialled, never merely the first one listed.
        const storeEntry = this._remoteWriteEntry(scope)
        const attemptedTokenFp = storeEntry?.token ? tokenHealthKey(storeEntry.token) : undefined
        // Idempotency key for this write: random, minted
        // once, persisted on the outbox entry, never derived from an id.
        const pushKey = randomUUID()
        let write: QueuedWrite | undefined
        if (!storeEntry) {
          // Resolver gave us a driver (probably readonly), but we can't queue
          // an outbox entry without a writable target. Skip outbox; the
          // remote driver call below will surface the readonly error.
          logger.warning(`[plur:learn] remote driver resolved for scope=${scope} but no writable entry — skipping outbox`)
        } else {
          write = {
            target_url: storeEntry.url!,
            target_scope: scope,
            queued_at: now,
            last_attempt: now,
            attempt_count: 0,
            last_error: '',
            // One key per logical write, reused by every retry of it.
            idempotency_key: pushKey,
            // A save from a remote-only folder may only be delivered or
            // deleted, never made a local row.
            ...(this._remoteOnly ? { remote_only: true, remote_only_folder: this._remoteOnly.folder } : {}),
          }
          // The body is on the row before it is sent, like the key. A correction
          // whose target has no id on the server yet waits for a flush.
          const edges = this._wireSupersedes(engram, storeEntry.url!, canDelegate && context?.supersedes?.length ? await ps.loadByIds!(context.supersedes) : engrams, { keepUnknown: true })
          if (edges.kept.length > 0) write.server_edges = edges.kept
          if (edges.waits_for) write.waits_for = edges.waits_for
          else { freezeBody(write, engram, storeEntry.url!, edges); markSend(write) }
          ;(engram as any).structured_data = { ...((engram as any).structured_data ?? {}), _outbox: write }
        }
        // Incremental write: append the new engram; on a store without
        // `append` this saves the corpus in hand, which already carries the
        // superseded_by back-edges — so the second write below is skipped.
        // Reverse edges in secondary stores, re-checked under that
        // store's lock; undone if the new row cannot be written.
        const undoSecondary = await this._landSecondarySupersedes(engram, secondarySupersedes)
        try { await this._appendEngram(engrams, engram) } catch (err) { await undoSecondary(); throw err }
        if (this._primaryStore.append) {
          await this._updateEngrams(engrams, supersededTargets)
        }
        await this._syncIndex()
        for (const m of this._dropQuotes(engram.relations?.supersedes ?? [])) logger.warning(`[plur] learn: ${m}`)

        const body = write?.body
        const rowsSeen: RowsSeen = { stamp: this._engramsFileStamp(), keys: new Map([[engram.id, pushKey]]), leaving: new Map() }
        // Fire-and-forget push, started only after the local write commits (a transactional store would otherwise
        // hand over a dead connection). Push failure and local cleanup failure are caught SEPARATELY, so a cleanup
        // error is never recorded as a failed push (that would duplicate on retry). The trailing `.catch()` is
        // load-bearing: an unhandled rejection would terminate the host process.
        if (!write?.waits_for) this._afterStoreCommit(() => {
          this._outboxInFlight.add(engram.id)
          void (async () => {
            // One pusher per entry: a flush that started between the local write
            // and this push does not POST it too.
            if (this._claimOutboxEntry(engram.id, () => pushKey).status === 'busy') {
              await this._editQueuedWrite(engram.id, pushKey, unmarkSend)
              return
            }
            // Forgotten, moved, marked private or given readers since the save: not sent.
            if (write && (!(await this._outboxRowStillQueued(engram.id, pushKey, rowsSeen)) || staysHere(rowsSeen.leaving.get(engram.id)))) {
              await this._editQueuedWrite(engram.id, pushKey, unmarkSend)
              this._releaseOutboxClaim(engram.id)
              return
            }
            let pushed = false
            // Keep the id the server assigned — if a forget/rescope
            // cancels the delivery while this POST is on the wire, the accepted
            // remote copy is queued for retirement by that id.
            let serverId: string | undefined
            let maybeTheirs = false
            try {
              const answer = await remoteDriver.appendAndGetServerId(engram, { idempotencyKey: pushKey, body })
              serverId = answer.id
              maybeTheirs = answer.deduplicated === true && !answer.by_key
              this._noteSeenOnServer([{ id: serverId, scope: engram.scope }])
              if (write) this._noteDelivered(engram.id, serverId, write.target_url, maybeTheirs)
              pushed = true
              this._countHeldSent(engram)
              this._noteRemoteWriteSucceeded(remoteDriver.endpointUrl)
            } catch (err) {
              // The POST did not land. The in-flight claim is still held, and is
              // released only by the `finally` below, AFTER this bookkeeping
              // write: released before it, another writer could
              // take the row in the gap and put its own POST on the wire.
              // Already saved locally with outbox metadata — will be retried.
              logger.warning(`[plur:outbox] immediate push failed for ${engram.id}, queued for retry: ${(err as Error).message}`)
              await this._withStoreLock(this.paths.engrams, async () => {
                // Targeted read: only this engram's outbox bookkeeping.
                const fresh = await this._loadTargeted([engram.id])
                const target = fresh.find(e => e.id === engram.id) as any
                // An edit made meanwhile is another write, which was not attempted.
                if (target?.structured_data?._outbox?.idempotency_key === pushKey) {
                  recordAttempt(target.structured_data._outbox, classifyRemoteFailure(err), now, attemptedTokenFp, remoteDriver.endpointUrl)
                  target.structured_data._outbox.last_error = (err as Error).message
                  // Incremental write: only the outbox bookkeeping changed.
                  await this._updateEngrams(fresh, [target as Engram])
                } else if (target && write && mayHaveStored(classifyRemoteFailure(err))
                  && withdrawUnheard(target, { url: write.target_url, scope, key: pushKey, text: textHash(engram.statement) }, now)) {
                  await this._updateEngrams(fresh, [target as Engram])
                }
              })
              this._releaseOutboxClaim(engram.id)
              return
            }

            if (!pushed) return
            // Remote has it. Remove the local copy — and if this fails, say so
            // rather than re-queueing something already accepted.
            try {
              await this._withStoreLock(this.paths.engrams, async () => {
                // NOT `_loadTargeted`: this REMOVES a row, and the only
                // removal primitive `PrimaryStore` has is a whole-corpus save of
                // the array without it. A one-row targeted read here would be a
                // full replace by an empty array — the corpus, deleted. It stays
                // a full load until there is a `remove`/`deleteMany` seam.
                const fresh = await this._primaryStore.load()
                const idx = fresh.findIndex(e => e.id === engram.id)
                // Hand off only a row that is STILL queued FOR THIS STORE. A
                // forget() or a local rescope that landed while the POST was in
                // flight cancelled the delivery; an update or a rescope to
                // another store RETARGETED it — the row still carries `_outbox`,
                // but for a store that has not received it. Deleting the row in
                // either case loses a decision; keep it and say so.
                const pushedTarget = storeEntry ? { url: storeEntry.url!, scope } : undefined
                if (idx !== -1 && pushedTarget && holdsMarkedRow(fresh[idx], { ...pushedTarget, id: serverId, key: pushKey, text: textHash(engram.statement), maybeTheirs }, now)) {
                  await this._updateEngrams(fresh, [fresh[idx]])
                  return
                }
                // Edited during the push: the edit stays queued, as a correction
                // of the version the server just stored.
                if (idx !== -1 && pushedTarget && (fresh[idx] as any).structured_data?._outbox?.idempotency_key !== pushKey
                  && correctsDelivered(fresh[idx], { ...pushedTarget, id: serverId, key: pushKey, maybeTheirs })) {
                  await this._updateEngrams(fresh, [fresh[idx]])
                  return
                }
                if (idx !== -1 && !Plur._stillQueuedFor(fresh[idx], pushedTarget)) {
                  const retargeted = Plur._stillQueued(fresh[idx])
                  // Queue a durable "retire on remote" entry for the
                  // copy the remote just accepted; flushOutbox() retries it (and,
                  // for a retargeted row, before it delivers to the new store).
                  const queuedRetire = serverId
                    ? Plur._queueRetireRemote(fresh[idx], { url: pushedTarget?.url ?? '', scope, id: serverId, key: pushKey, text: textHash(engram.statement), maybeTheirs }, new Date().toISOString())
                    : false
                  if (queuedRetire) await this._updateEngrams(fresh, [fresh[idx]])
                  logger.warning(
                    `[plur:outbox] ${engram.id} reached the remote${serverId ? ` as ${serverId}` : ''} after its delivery `
                    + (retargeted
                      ? `was retargeted to another store during the push. The local record stays queued for the new store`
                      : `was cancelled locally (forget/rescope during the push). The local record is kept`)
                    + (queuedRetire
                      ? `; the old copy is queued for retirement and the next flush retires it.`
                      : `; the remote copy must be retired there.`),
                  )
                  return
                }
                if (idx !== -1) {
                  fresh.splice(idx, 1)
                  // Deliberate removal: the remote accepted this engram, so the
                  // local copy is redundant by design (passes the shrink guard).
                  await this._writeEngrams(this.paths.engrams, fresh, { allowShrink: true })
                  await this._syncIndex()
                }
              })
            } catch (err) {
              // Retried by the next flush with the same key: a
              // key-honouring server collapses it; one that ignores keys may
              // hold one duplicate.
              logger.warning(
                `[plur:outbox] ${engram.id} was accepted by the remote but its local copy could not be removed: `
                + `${(err as Error).message}. The next flush will retry it with the same idempotency key.`,
              )
            } finally {
              this._releaseOutboxClaim(engram.id)
            }
          })().catch(err => {
            logger.warning(`[plur:outbox] background push for ${engram.id} failed unexpectedly: ${(err as Error).message}`)
          }).finally(() => { this._outboxInFlight.delete(engram.id) })
        })

        this._appendHistory({
          event: 'engram_created',
          engram_id: engram.id,
          timestamp: now,
          data: { type: engram.type, scope: engram.scope, source: engram.source, routed_to: 'remote', outbox: true },
        })
        if (unpersistableHit) await this._noteUnpersistableRecurrence(unpersistableHit, scope, engram.id)
        pass?.committed('learn', engram)
        return engram
      }

      // Incremental write: same shape as the outbox path above — append
      // the new engram, then persist superseded_by back-edges when the append
      // was targeted (a fallback save already wrote them with the corpus).
      // Reverse edges in secondary stores, re-checked under that
      // store's lock; undone if the new row cannot be written.
      const undoSecondary = await this._landSecondarySupersedes(engram, secondarySupersedes)
      try { await this._appendEngram(engrams, engram) } catch (err) { await undoSecondary(); throw err }
      if (this._primaryStore.append) {
        await this._updateEngrams(engrams, supersededTargets)
      }
      await this._syncIndex()
      for (const m of this._dropQuotes(engram.relations?.supersedes ?? [])) logger.warning(`[plur] learn: ${m}`)
      this._appendHistory({
        event: 'engram_created',
        engram_id: engram.id,
        timestamp: now,
        data: { type: engram.type, scope: engram.scope, source: engram.source },
      })
      if (unpersistableHit) await this._noteUnpersistableRecurrence(unpersistableHit, scope, engram.id)
      pass?.committed('learn', engram)
      return engram
    }, { retryIfLost: true })
  },

  async _spareLocked(context: LearnContext, driver: RemoteStore, scope: string): Promise<LearnContext> {
    const local = this._remoteOnly ? [] : await this._loadTargeted(context.supersedes!)
    const keep: string[] = [], link: string[] = []
    let locked = false
    for (const t of context.supersedes!) {
      // What counts is the row the server would replace, whatever a memory here
      // with the same id says. Read now: the cache can be older than the lock.
      const mine = local.find(e => e.id === t)
      const [there] = this._wireSupersedes({ relations: { supersedes: [t] } } as Engram, driver.endpointUrl, local, { keepUnknown: true }).ids
      const theirs = there === undefined ? undefined : await driver.getById(this._stripRemotePrefix(there, scope)).catch(() => null)
      if (mine?.commitment === 'locked' || theirs?.commitment === 'locked') locked = true
      else (theirs === null ? link : keep).push(t)
    }
    if (keep.length === context.supersedes!.length) return context
    return {
      ...context, supersedes: keep,
      ...(link.length ? { related: [...new Set([...(context.related ?? []), ...link])] } : {}),
      ...(locked ? { commitment: 'draft' as const } : {}),
    }
  },

  async _takesDrafts(driver: RemoteStore | null, timeoutMs = 3_000): Promise<boolean> {
    if (!driver) return false
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); timer.unref?.() })
    try { return await Promise.race([driver.hasCapability(DRAFT_CAPABILITY), late]) } catch { return false } finally { clearTimeout(timer) }
  },

  _heldNeedsLocalStore(extension: string): ExtensionRefusedError {
    return new ExtensionRefusedError(extension, 'save', `extension "${extension}" holds it for review, and this folder keeps nothing on this machine to review`)
  },

  async nearDuplicates(statement: string, context?: LearnContext, excludeId?: string): Promise<{ mode: 'cosine' | 'lexical' | 'hash-only'; near_duplicates?: Array<{ id: string; score: number }> }> {
    // Respect the existing dedup switches. This costs a bounded recall plus one
    // query embedding on every learn, which is a real addition to a hot path —
    // so `dedup.enabled: false` or `mode: 'off'` must turn it off, exactly as
    // they turn off the batch path's similarity pass. Reporting is worth paying
    // for by default; it should not be unavoidable.
    const dedupCfg = this.config.dedup ?? {}
    if (dedupCfg.enabled === false || dedupCfg.mode === 'off') return { mode: 'hash-only' }
    // remote-only: no embedder (see recallSemantic).
    if (this._activeBinding()) return { mode: 'hash-only' }
    let candidates: Engram[] = []
    try {
      try {
        candidates = await this.withoutWithheld(await this.recall(statement, { limit: 6, include_replaced: true, [OWN_READ]: true } as RecallOptions))
      } catch { candidates = [] }
      candidates = candidates.filter(c => c.status === 'active' && c.id !== excludeId)
      // Mirror the batch path's scope-awareness.
      if (context?.scope) candidates = candidates.filter(c => c.scope === context.scope)
      if (candidates.length === 0) return { mode: 'hash-only' }

      const query = searchTextFrom({
        statement,
        domain: context?.domain,
        tags: context?.tags,
        rationale: context?.rationale,
        source: context?.source,
        dual_coding: context?.dual_coding as never,
        knowledge_anchors: context?.knowledge_anchors as never,
        structured_data: context?.structured_data,
      })
      const { embeddingSearchWithScores } = await import('../embeddings.js')
      // Dynamic, matching how learn-async is loaded elsewhere in this class —
      // and imported rather than re-declared so both write paths observe at the
      // same floor and the recorded distribution stays comparable.
      const { NEAR_DUPLICATE_OBSERVATION_FLOOR } = await import('../learn-async.js')
      const scored = await embeddingSearchWithScores(candidates, query, candidates.length, this.paths.root)
      if (scored.length === 0) return { mode: 'lexical', near_duplicates: closestByWords(statement, candidates) }

      // Carry the neighbour's own text, not just its id. Reporting id+score
      // alone makes "read the neighbour first" an extra tool call, which tends
      // not to get made.
      const ranked = scored
        .map(s => ({
          id: s.engram.id,
          score: s.score,
          statement: s.engram.statement.length > 240
            ? `${s.engram.statement.slice(0, 240)}…`
            : s.engram.statement,
        }))
        .sort((a, b) => b.score - a.score)
      const top = ranked[0]
      if (top.score >= NEAR_DUPLICATE_OBSERVATION_FLOOR) {
        try {
          this._appendHistory({
            event: 'dedup_near_duplicate',
            engram_id: top.id,
            timestamp: this._now().toISOString(),
            data: {
              content_hash: computeContentHash(statement),
              top_score: Number(top.score.toFixed(4)),
              scope: context?.scope ?? null,
              incoming_has_domain: Boolean(context?.domain),
              incoming_has_rationale: Boolean(context?.rationale),
              path: 'learn',
            },
          })
        } catch { /* observation only */ }
      }
      // A near-paraphrase of the engram just written (same
      // scope, cosine >= 0.92) is not merged at write time; it is queued for
      // the next consolidation plan. Only after a write (`excludeId` names it).
      if (excludeId && this._reinforceExactEnabled(context)) {
        try {
          const own = context?.scope ?? (await this.rowForChange(excludeId))?.scope
          if (own) {
            this._queueParaphrases(excludeId, own, scored
              .filter(s => s.engram.scope === own)
              .map(s => ({ id: s.engram.id, score: s.score, scope: s.engram.scope })))
          }
        } catch { /* queueing is best effort */ }
      }
      return { mode: 'cosine', near_duplicates: ranked.slice(0, 3) }
    } catch (err) {
      logger.warning(`near-duplicate reporting without a model: ${err}`)
      return candidates.length > 0 ? { mode: 'lexical', near_duplicates: closestByWords(statement, candidates) } : { mode: 'hash-only' }
    }
  },

  async learnRouted(statement: string, context?: LearnContext, options?: LearnRoutedOptions): Promise<Engram> {
    const ctx = Plur._lockBinding.getStore()
    const git = ctx?.plur === this ? ctx.git : this._boundGit
    const engram = await this._learnRouted(statement, context, options)
    this._savedIn.set(engram, git)
    return engram
  },

  async _learnRouted(statement: string, context?: LearnContext, options?: LearnRoutedOptions): Promise<Engram> {
    // The caller's deadline for the server leg ONLY. Local work (load, dedup,
    // write, index) is never raced: a slow local save is a success. A server
    // that does not answer inside the deadline takes the outbox fallback, so
    // the engram is always stored somewhere.
    const remoteTimeoutMs = options?.remoteTimeoutMs ?? DEFAULT_REMOTE_WRITE_TIMEOUT_MS
    if (!(Number.isFinite(remoteTimeoutMs) && remoteTimeoutMs > 0)) {
      throw new TypeError('plur.learnRouted: remoteTimeoutMs must be a positive number of milliseconds')
    }
    this._assertWritable()
    context = this._withRuntimeAttribution(context)
    // The write gate runs first; an extension's write hook attaches after it and sees normalised text.
    ;({ statement, context } = this._validateLearnInput('learnRouted', statement, context))
    const guarded = await this._guardSensitiveScope(statement, context)
    const scope = guarded.scope
    this._refuseScopeConflict(scope)
    context = guarded.context
    // Fail fast on malformed valid_from/valid_until (pure validation),
    // mirroring learn() — before dedup can short-circuit the write.
    resolveValidity(statement, context)
    const remoteDriver = this._resolveRemoteStoreForScope(scope)
    const attemptedToken = this._remoteWriteEntry(scope)?.token
    const attemptedTokenFp = attemptedToken ? tokenHealthKey(attemptedToken) : undefined
    // An engram the caller explicitly marked private does not go to a remote
    // store, whichever method was called. Take the local route and let
    // learn() apply its private-engram branch.
    if (!remoteDriver || staysHere(context)) {
      // Local route — sync learn() owns dedup, build, write, history. learn()'s
      // own guard sees the already-demoted (local) context and no-ops, so the
      // demotion marker is stamped here for the learnRouted-demoted case.
      const engram = await this.learn(statement, context, { ownerConfirmed: options?.ownerConfirmed })
      if (guarded.demotion) {
        ;(engram as any).structured_data = {
          ...((engram as any).structured_data ?? {}),
          _demoted: guarded.demotion,
        }
      }
      // Mirror the demotion re-stamp for the auto-route marker,
      // so an unscoped local-routed write surfaces its routing decision even if
      // the inner learn() took a dedup/recurrence path that didn't stamp it.
      if (guarded.routed) {
        ;(engram as any).structured_data = {
          ...((engram as any).structured_data ?? {}),
          _routed: guarded.routed,
        }
      }
      // A shared scope matched and was refused. Stamped the same
      // way and only when present, so a caller can report what did NOT happen.
      if (guarded.refusedShared) {
        ;(engram as any).structured_data = {
          ...((engram as any).structured_data ?? {}),
          _routeRefused: guarded.refusedShared,
        }
      }
      return engram
    }
    // Remote route — dedup against the merged local+cached-remote view,
    // then POST and merge the server-assigned ID into the local engram
    // representation we hand back to the caller. On failure, save to
    // local outbox for retry.
    const allEngrams = await this._writeDedupCorpus(scope)
    if (context?.supersedes?.length && !context.supersedes_unless_locked) {
      this._refuseLockedSupersede(context.supersedes, [...(this._remoteOnly ? [] : await this._loadTargeted(context.supersedes)), ...allEngrams], options)
    }
    if (context?.supersedes_unless_locked && context.supersedes?.length) context = await this._spareLocked(context, remoteDriver, scope)
    // A same-scope match only in a pack or a readonly store does
    // not absorb the write; it is POSTed and the match noted in history.
    const { hit: hashMatch, foreign: unpersistableHit } = await this._firstPersistableHit(
      allEngrams, this._hashDedupPredicate(statement, scope), scope,
    )
    if (hashMatch && !this._incomingCarriesNewContent(hashMatch, context)) {
      // Mutate + persist if local; otherwise return mutated (best-effort)
      return await this._withStoreLock(this.paths.engrams, async () => {
        const engrams = await this._primaryStore.load()
        return await this._recordDuplicate(hashMatch, engrams, scope, context, statement)
      })
    }
    // Cross-scope recurrence does NOT absorb here: this is the remote
    // route, and an explicit write to a team store must reach it
    // (`_crossScopeRecurrenceApplies`). Only the same-scope match above
    // absorbs a write. A cross-scope hit is still CREDITED.
    const inferred = context?.claim_class === 'inferred'
    const { hit: crossMatch } = await this._crossScopeMatch(statement, allEngrams, scope, { creditOnly: true, inferred, heldBack: this._heldBack(context) })
    if (crossMatch && !inferred) {
      // Decided BEFORE the recurrence is recorded, exactly as learn() does —
      // recording can broaden `crossMatch` to global, and reading the flag
      // afterwards would turn an absorbed save into a second team write.
      const teamValidation = this._isTeamValidation(scope, crossMatch)
      const credited = await this._withStoreLock(this.paths.engrams, async () => {
        const engrams = await this._primaryStore.load()
        return await this._recordCrossScopeRecurrence(crossMatch, engrams, scope, context)
      })
      // A team validation of a non-shared engram does not stand in for the
      // team write — fall through and POST the team copy. Nor does any
      // cross-scope hit for a remote write scope (see above).
      if (!teamValidation && this._crossScopeRecurrenceApplies(scope)) return credited
    }
    const now = this._now().toISOString()
    const pass = await this._writePass(context)
    let localPlaceholder = this._buildEngramShape(statement, scope, context, now, undefined, undefined, guarded.scopeSource)
    // Stamp the auto-route marker on the remote-routed shape so
    // the decision survives onto the server engram and into the MCP response.
    if (guarded.routed) {
      ;(localPlaceholder as any).structured_data = {
        ...((localPlaceholder as any).structured_data ?? {}),
        _routed: guarded.routed,
      }
    }
    if (guarded.refusedShared) {
      ;(localPlaceholder as any).structured_data = {
        ...((localPlaceholder as any).structured_data ?? {}),
        _routeRefused: guarded.refusedShared,
      }
    }
    // Hard-tier cap on the remote route. The engram is built here and POSTed,
    // so this is a write path that produces a hard-tier engram exactly like
    // learn() — and so is the local fallback below. Both run under ONE hold of
    // the store lock, taken only for a hard-tier write so ordinary remote
    // writes keep their lock-free POST. The cost is estimated with an id of
    // the longest shape either outcome can carry (the server's id, or a local
    // one), since neither is known until after the POST.
    // Extensions are asked once, before the request leaves. The server gives
    // the row its id, so they see the placeholder id.
    if (pass) localPlaceholder = await pass.ask('learn', localPlaceholder)
    const held = heldBy(localPlaceholder)
    if (staysHere(localPlaceholder, localPlaceholder.commitment !== 'draft' || await this._takesDrafts(remoteDriver, remoteTimeoutMs))) {
      if (this._remoteOnly) throw held ? this._heldNeedsLocalStore(held) : new DraftNotAcceptedError('this save', remoteDriver.endpointUrl)
      ;(localPlaceholder as any).structured_data = { ...((localPlaceholder as any).structured_data ?? {}), _awaitsReview: { scope } }
      return await this._withStoreLock(this.paths.engrams, async () => {
        const engrams = await this._primaryStore.load()
        const engram = { ...localPlaceholder, id: generateEngramId([...engrams, ...allEngrams], await this._idsInUse(), this._now()) }
        this._rememberMintedId(engram.id)
        await this._assertHardTierFits(engram)
        await this._appendEngram(engrams, engram)
        await this._syncIndex()
        this._appendHistory({
          event: 'engram_created',
          engram_id: engram.id,
          timestamp: now,
          data: { type: engram.type, scope, source: engram.source, held: true },
        })
        pass?.committed('learn', engram)
        return engram
      }, { retryIfLost: true })
    }
    const sent = async (commit: Promise<Engram>): Promise<Engram> => {
      const engram = await commit
      pass?.committed('learn', engram)
      return engram
    }
    if (isHardPinned(localPlaceholder as never)) {
      return await this._withStoreLock(this.paths.engrams, async () => {
        await this._assertHardTierFits({ ...localPlaceholder, id: 'ENG-XXXXXX-0000-00-00-000' })
        return await sent(this._commitRemoteRouted(localPlaceholder, remoteDriver, scope, now, allEngrams, unpersistableHit, true, remoteTimeoutMs, attemptedTokenFp))
      })
    }
    return await sent(this._commitRemoteRouted(localPlaceholder, remoteDriver, scope, now, allEngrams, unpersistableHit, false, remoteTimeoutMs, attemptedTokenFp))
  },

  async _commitRemoteRouted(localPlaceholder: Engram, remoteDriver: RemoteStore, scope: string, now: string, allEngrams: Engram[], unpersistableHit: Engram | null, lockHeld: boolean, remoteTimeoutMs?: number, attemptedTokenFp?: string): Promise<Engram> {
    let serverEngram: Engram
    // Idempotency key for this write. The placeholder's id
    // is `__pending__` on EVERY direct write, so it can never be the key: a
    // server honouring the contract would collapse them all into the first.
    const writeKey = randomUUID()
    const write: QueuedWrite = {
      target_url: remoteDriver.endpointUrl, target_scope: scope, queued_at: now, last_attempt: now,
      attempt_count: 0, last_error: '', idempotency_key: writeKey,
    }
    const edges = this._wireSupersedes(localPlaceholder, remoteDriver.endpointUrl, allEngrams, { keepUnknown: true })
    if (edges.kept.length > 0) write.server_edges = edges.kept
          if (edges.waits_for) write.waits_for = edges.waits_for
    else { freezeBody(write, localPlaceholder, remoteDriver.endpointUrl, edges); markSend(write) }
    try {
      // Not attempted: the write it corrects has no id on the server yet.
      if (write.waits_for) throw new Error(`waits for ${write.waits_for}, which has not reached the server yet`)
      // AbortSignal.timeout is unref'd: it never keeps a one-shot CLI alive.
      const signal = remoteTimeoutMs !== undefined ? AbortSignal.timeout(remoteTimeoutMs) : undefined
      try {
        const { id: serverId, review_required } = await remoteDriver.appendAndGetServerId(localPlaceholder, { idempotencyKey: writeKey, body: write.body, signal })
        serverEngram = { ...localPlaceholder, id: serverId }
        if (review_required) this._heldForReview.add(serverEngram)
        if (edges.dropped.length > 0) logger.warning(`[plur:learnRouted] ${serverId}: it supersedes ${edges.dropped.join(', ')}, which live only on this machine; the server's copy leaves those edges out`)
        this._noteSeenOnServer([{ id: serverId, scope }])
        this._noteRemoteWriteSucceeded(remoteDriver.endpointUrl)
      } catch (inner) {
        // Say what happened in words a person can act on: the caller's
        // deadline passed with no answer. Recorded as the outbox's last_error.
        if (inner instanceof RemoteAbortedError && remoteTimeoutMs !== undefined) {
          inner.message = `the server did not answer within ${remoteTimeoutMs}ms (unreachable or not responding)`
        }
        throw inner
      }
    } catch (err) {
      // Remote failed — save locally with outbox metadata for retry.
      // Defensive lookup; the catch is the graceful-fallback path that must
      // never throw. If no writable entry matches the scope (e.g. readonly
      // remote), we still save the local engram but omit the outbox marker —
      // the retry path will skip it. The resolver's writable entry; never throws.
      const storeEntry = this._remoteWriteEntry(scope)
      const saveFallback = async () => {
        const engrams = await this._primaryStore.load()
        localPlaceholder.id = generateEngramId([...engrams, ...allEngrams], await this._idsInUse(), this._now())
        this._rememberMintedId(localPlaceholder.id)
        if (storeEntry) {
          // The same key and body the failed attempt carried: if that POST did
          // land (a timeout after the server stored it), the retry is collapsed.
          if (!write.waits_for) recordAttempt(write, classifyRemoteFailure(err), now, attemptedTokenFp, storeEntry.url)
          ;(localPlaceholder as any).structured_data = {
            ...((localPlaceholder as any).structured_data ?? {}),
            _outbox: {
              ...write,
              target_url: storeEntry.url!,
              last_error: write.waits_for ? '' : (err as Error).message,
              ...(this._remoteOnly ? { remote_only: true, remote_only_folder: this._remoteOnly.folder } : {}),
            },
          }
        } else {
          logger.warning(`[plur:learnRouted] no writable store for scope=${scope} — saving locally without outbox marker`)
        }
        // Incremental write: the fallback engram is new by construction
        // (its id was just minted above).
        await this._appendEngram(engrams, localPlaceholder)
        await this._syncIndex()
        this._appendHistory({
          event: 'engram_created',
          engram_id: localPlaceholder.id,
          timestamp: now,
          data: { type: localPlaceholder.type, scope, source: localPlaceholder.source, routed_to: 'outbox', error: (err as Error).message },
        })
        if (unpersistableHit) await this._noteUnpersistableRecurrence(unpersistableHit, scope, localPlaceholder.id)
        logger.warning(`[plur:outbox] remote write failed for ${localPlaceholder.id}, queued for retry: ${(err as Error).message}`)
        return localPlaceholder
      }
      return lockHeld ? await saveFallback() : await this._withStoreLock(this.paths.engrams, saveFallback, { retryIfLost: true })
    }

    // History is appended OUTSIDE the try that guards the remote write: a
    // history failure (EACCES, disk full) after the server persisted the
    // engram must not be caught as a REMOTE failure, or the fallback creates a
    // second local engram plus an outbox entry and the next flush duplicates
    // it remotely. A bookkeeping write must never be able to undo, or appear
    // to undo, a commit that succeeded.
    try {
      this._appendHistory({
        event: 'engram_created',
        engram_id: serverEngram.id,
        timestamp: now,
        data: { type: serverEngram.type, scope: serverEngram.scope, source: serverEngram.source, routed_to: 'remote' },
      })
      this._countHeldSent(serverEngram)
      if (unpersistableHit) await this._noteUnpersistableRecurrence(unpersistableHit, scope, serverEngram.id)
    } catch (err) {
      logger.warning(
        `[plur] engram ${serverEngram.id} was stored remotely but its history record could not be ` +
        `written: ${(err as Error).message}. The engram is safe; the local audit trail is incomplete.`,
      )
    }
    this._remoteDelivered.add(serverEngram)
    this._heldBy.set(serverEngram, remoteDriver.endpointUrl)
    return serverEngram
  },

  deliveryOf(engram: Engram, requestedScope?: string, folder?: GitScopeOutcome | null): { destination: string; explained?: true; delivery: LearnDelivery; warning?: string; reason?: string; reason_code?: OutboxReasonCode; host?: string; server_id?: string; held_for_review?: true } {
    const delivered = this._deliveryDetails(engram, requestedScope)
    // Only the server's copy remains once it is delivered: say what that one lacks.
    if (delivered.delivery !== 'local' || (engram as any).structured_data?._awaitsReview) {
      const parts = unsentContent(this._withoutExtensionSlots(engram))
      if (parts.length > 0) {
        delivered.warning = [delivered.warning, `A team server does not take this part of the memory, so it is not kept: ${parts.join(', ')}. Put what matters in the statement or the rationale.`].filter(Boolean).join(' ')
      }
    }
    const target = resolveScopeTarget(engram.scope, this.config.stores ?? [])
    const ctx = Plur._lockBinding.getStore()
    const git = requestedScope !== undefined ? null
      : folder !== undefined ? folder
      // The folder the save was made in: another may be bound by now (#1704).
      : this._savedIn.has(engram) ? this._savedIn.get(engram) : ctx?.plur === this ? ctx.git : this._boundGit
    const demoted = (engram as any).structured_data?._demoted as { from: string } | undefined
    const mismatch = requestedScope && requestedScope !== engram.scope && isSharedScope(requestedScope)
      && !(engram as any).structured_data?._demoted
    const held = heldBy(engram)
    const awaits = (engram as any).structured_data?._awaitsReview !== undefined
    const localReason = held ? `the extension "${held}" holds it for review; it is kept on this machine as a draft, waiting for review`
      : awaits ? `it is a draft waiting for review, and the server for ${engram.scope} does not take drafts; it is sent after you approve it` : demoted
      ? `sensitive content was kept private instead of being sent to ${demoted.from}`
      : mismatch ? `recorded on an existing memory in ${engram.scope}; nothing was sent to ${requestedScope}`
      : isSharedScope(engram.scope) && urlGroupsForScope(engram.scope, this.config.stores ?? []).length > 0
        ? `this save was not sent to the store for ${engram.scope}` : undefined
    const destination = formatSaveDestination({
      delivery: delivered.delivery, scope: engram.scope, server: delivered.host,
      shared: isSharedScope(engram.scope), folder: git,
      unauthorizedOn: target.kind === 'unauthorized' ? target.server : undefined,
      queuedReason: delivered.reason, localReason, heldForReview: delivered.held_for_review,
      waitsForReview: engram.commitment === 'draft' && delivered.delivery !== 'local',
    })
    return { ...delivered, destination, ...(delivered.delivery === 'local' && destination.includes(' — ') ? { explained: true as const } : {}) }
  },

  _deliveryDetails(engram: Engram, requestedScope?: string): {
    delivery: LearnDelivery
    warning?: string
    /** Only for `outbox`: why it was queued, in plain words, with what to do. */
    reason?: string
    reason_code?: OutboxReasonCode
    /** Only for `remote`: the server that holds it — the normalized endpoint
     *  (no userinfo), as recall's `remote.hosts[].host` names it. Absent when
     *  this process cannot tell. */
    host?: string
    /** Only for a write this process sent: the id of the server's row, as its
     *  dashboard shows it. Recall uses the namespaced form of it. */
    server_id?: string
    /** Only for `remote`: the server holds it for an admin's approval. */
    held_for_review?: true
  } {
    const e = engram as any
    const stores = this.config.stores ?? []
    if (requestedScope && requestedScope !== engram.scope && isSharedScope(requestedScope)
        && !e.structured_data?._demoted) {
      return {
        delivery: 'local',
        warning: `You saved to shared scope "${requestedScope}", but this matched an existing engram in ` +
          `"${engram.scope}" and was recorded on it as a recurrence. Nothing was written to ` +
          `"${requestedScope}" or sent to its store, so that team will not see it.`,
      }
    }
    let delivery: LearnDelivery
    if (this._remoteDelivered.has(engram)) delivery = 'remote'
    else if (e.structured_data?._outbox) delivery = 'outbox'
    else if (typeof e._storeScope === 'string') {
      // A dedup/recurrence hit on a row read from a secondary store: it lives
      // wherever the store that SERVED it lives. Classified by the loader's
      // `_fromRemoteStore` marker, never by the scope's first store entry — a
      // url store and a path store can share one scope.
      delivery = e._fromRemoteStore === true ? 'remote' : 'local'
    } else delivery = 'local'
    if (delivery === 'outbox') return { delivery, ...this._outboxReason(engram) }
    if (delivery === 'remote') {
      const held = this._heldBy.get(engram)
      return {
        delivery,
        ...(held ? { host: normalizeEndpointUrl(held) } : {}),
        ...(this._remoteDelivered.has(engram) ? { server_id: engram.id } : {}),
        ...(this._heldForReview.has(engram) ? { held_for_review: true as const } : {}),
      }
    }
    if (!isSharedScope(engram.scope)) return { delivery }
    if (hasRestrictedReaders(engram)) return { delivery, warning: `Saved on this machine only: ${READERS_STAY_REASON}. Here the readers are a filter, not a lock: whoever can open the store files can read it.` }

    const scope = engram.scope
    const target = resolveScopeTarget(scope, stores)
    if (target.kind === 'unauthorized') {
      return {
        delivery,
        warning: `Scope "${scope}" is not granted to you on ${target.server}; this engram was saved on this machine only.`,
      }
    }
    const urlStores = urlGroupsForScope(scope, stores).flat()
    if (e.structured_data?._awaitsReview) {
      return { delivery, warning: `This is a draft waiting for review. The server for "${scope}" does not take drafts, so it stays on this machine. ` +
        `Approve it (give it another commitment) and it is sent.` }
    }
    let why: string
    // A stored `private` does not say why the row stayed here: rows written
    // before visibility stopped being defaulted all carry it, and a duplicate
    // match returns the existing row. The store config tells the cases apart.
    if (urlStores.length > 0 && urlStores.every(s => s.readonly === true)) {
      why = 'the store registered for it is read-only, so this engram was saved on this machine only'
    } else if (urlStores.length > 0) {
      why = 'this engram was not sent to the store registered for it (an explicitly private write, or a match ' +
        'with a copy already saved on this machine)'
    } else {
      why = 'no remote store is registered for exactly that scope, so this engram was saved on this machine only'
    }
    return {
      delivery,
      warning: `Scope "${scope}" is shared, but ${why}. No one else will see it. ` +
        `To share this scope, register a writable store for "${scope}" ` +
        `(\`plur stores add --url <server> --scope ${scopeArg(scope) ?? '<scope>'}\` in a terminal, or plur_stores_add when that server is already configured). ` +
        `Engrams already saved here are not moved automatically.`,
    }
  },

  _outboxReason(engram: Engram): { reason: string; reason_code: OutboxReasonCode } {
    const ob = (engram as any).structured_data?._outbox as
      QueuedWrite | undefined
    const scope = ob?.target_scope ?? engram.scope
    const desktop = this._remedyHost === 'claude-desktop'
    const v = classifyOutboxFailure({
      host: this._remedyHost,
      last_status: ob?.last_status, last_failure: ob?.last_failure, write_failures: ob?.write_failures,
      last_error: ob?.last_error, scope,
      has_store: (this.config.stores ?? []).some(s => !!s.url && s.scope === scope && s.readonly !== true),
    })
    const status = ob?.last_status
    const kind = ob ? recordedFailureKind(ob) : undefined
    const queued = `Saved on this machine and queued for ${scope}`
    const retried = desktop
      ? 'It is retried at the next session start; restarting Claude Desktop starts one.'
      : 'It is retried on the next session start or `plur outbox --flush`.'
    if (ob?.waits_for && ob.attempt_count === 0) {
      return { reason_code: 'waiting', reason: `${queued}: it corrects ${ob.waits_for}, which has not reached the server yet. ${retried}` }
    }
    const unsetVar = TOKEN_ENV_UNSET_RE.exec(ob?.last_error ?? '')?.[1]
    if (unsetVar) {
      return {
        reason_code: 'token_env_unset',
        reason: desktop
          ? `${queued}: ${v.reason}. Next: ${v.next_step}.`
          : `${queued}: ${tokenEnvUnsetMessage(unsetVar, scope)}; then run \`plur outbox --flush\`.`,
      }
    }
    if (v.state === 'needs_action' && v.reason?.startsWith('no writable store')) {
      return { reason_code: 'no_store', reason: `${queued}: ${v.reason}. ${v.next_step ?? ''}`.trim() }
    }
    if (kind === 'auth') {
      return {
        reason_code: 'auth_rejected',
        reason: desktop
          ? `${queued}: the server rejected the key${status ? ` (HTTP ${status})` : ''} — it is expired or revoked. ` +
            `Next: ${v.next_step}.`
          : `${queued}: the store rejected the token${status ? ` (HTTP ${status})` : ''} — it is expired or revoked. ` +
            `Check it with \`plur login --status\`, refresh the token for ${scope} in config.yaml, then run \`plur outbox --flush\`.`,
      }
    }
    const reason_code = kind === undefined ? 'unreachable' : FAILURE_POLICY[kind].reason_code
    if (v.state === 'needs_action' || reason_code !== 'unreachable') {
      return {
        reason_code,
        reason: `${queued}: ${v.reason ?? (status !== undefined ? `the store answered HTTP ${status}` : `the store's answer could not be used (${ob?.last_error ?? ''})`)}.${v.next_step ? ` Next: ${v.next_step}.` : ` ${retried}`}`,
      }
    }
    return {
      reason_code: 'unreachable',
      reason: `${queued}: the server is unreachable (${ob?.last_error ?? 'no answer'}). ${retried}`,
    }
  },

  readIdFor(engram: { id: string; scope: string; readers?: unknown; visibility?: unknown }): string {
    // Kept on this machine whatever its scope.
    if (staysHere(engram)) return engram.id
    // Only a scope a server actually holds: a conflict or an ungranted scope
    // keeps its engram on this machine, under its local id.
    if (resolveScopeTarget(engram.scope, this.config.stores ?? []).kind !== 'remote') return engram.id
    return namespaceEngramId(engram.id, engram.scope)
  },

  _buildEngramShape(statement: string, scope: string, context: LearnContext | undefined, now: string, validity: ResolvedValidity = resolveValidity(statement, context), ancestorsOf: (id: string) => string[] = () => [], scopeSource: ScopeSource = context?.scope != null ? 'explicit' : 'default'): Engram {
    const type = context?.type ?? 'behavioral'
    const cogLevel = TYPE_TO_COGNITIVE[type] ?? 'remember'
    // A caller-supplied structured body / kind / outcome. A stated kind
    // decides memory_class when the caller gave none (experience and failure
    // lessons are episodic, rules and tool pointers procedural).
    const structured = validateLearnStructuredData(context?.structured_data)
    const memoryClass = context?.memory_class
      ?? (structured?.kind ? KIND_TO_MEMORY_CLASS[structured.kind] : undefined)
      ?? TYPE_TO_MEMORY_CLASS[type] ?? 'semantic'
    const commitment = context?.commitment ?? 'leaning'
    const readers = this._readersOf(context)
    // Agent pinning: `request` stores the row unpinned with a
    // pin request; `deny` was refused in _validateLearnInput.
    const pinRequested = context?.pinned === true && this._pinDecisionFor(context.actor) === 'request'
    const shape: Engram = {
      // Placeholder id — learn() overwrites it with the id it minted and
      // learnRouted with the server's assigned id before anything observes it.
      id: '__pending__',
      version: 2,
      status: 'active',
      consolidated: false,
      type,
      scope,
      // Stored only when the caller stated it. A save that names no
      // visibility writes no field, and every rule reads the absence as
      // private (`effectiveVisibility`) — so nothing is derived from `domain`
      // either, which would ship ordinary learns as public. Writing the
      // default here would make it impossible to tell a memory the user
      // marked private from one nobody said anything about.
      ...(context?.visibility !== undefined ? { visibility: context.visibility } : {}),
      ...(readers ? { readers } : {}),
      statement,
      rationale: context?.rationale,
      source: context?.source,
      domain: context?.domain,
      temporal: buildTemporal(validity, now),
      activation: {
        retrieval_strength: 0.7,
        storage_strength: 1.0,
        frequency: 0,
        last_accessed: now.slice(0, 10),
      },
      feedback_signals: { positive: 0, negative: 0, neutral: 0 },
      knowledge_type: { memory_class: memoryClass, cognitive_level: cogLevel as any },
      knowledge_anchors: (context?.knowledge_anchors ?? []).map(a => ({
        path: a.path,
        relevance: (a.relevance as 'primary' | 'supporting' | 'example') ?? 'supporting',
        snippet: a.snippet,
      })),
      associations: [],
      derivation_count: 1,
      tags: context?.tags ?? [],
      pack: null,
      abstract: context?.abstract ?? null,
      derived_from: context?.derived_from ?? null,
      // Who is answerable and what kind of claim this is.
      // Both absent when the caller supplied nothing: a missing agent is
      // honest, a guessed one is not.
      // The request's calling client (#1470) applies here as well as at the
      // entry of learn()/learnRouted(), so every engram built during a request
      // records it — a promoted team copy included.
      attribution: buildAttribution(this._withRuntimeAttribution(context), this._configuredIdentity()),
      claim_class: context?.claim_class,
      provenance: buildProvenanceBlock(context, ancestorsOf),
      dual_coding: context?.dual_coding,
      polarity: null,
      content_hash: computeContentHash(statement),
      commitment,
      locked_at: commitment === 'locked' ? now : undefined,
      locked_reason: commitment === 'locked' ? context?.locked_reason : undefined,
      created_at: now,
      updated_at: now,
      write_count: 1,
      injection_count: 0,
      sources: [this._buildSourceEntry(scope, context)],
      recurrence_count: 0,
      summary: autoSummary(statement, undefined),
      engram_version: 1,
      episode_ids: context?.session_episode_id ? [context.session_episode_id] : [],
      // The forward supersedes edge travels with the remote-routed shape.
      // The reverse superseded_by edge on remote targets is NOT patched
      // (best-effort — see LearnContext.supersedes docs).
      // `related`: batch learning links an item to the memory the
      // duplicate checker said it resembles, instead of overwriting that memory.
      // Forward edge only; the target is not modified.
      // A single id passed as a plain string (an untyped caller) is one id, not
      // a list of characters.
      relations: ((context?.supersedes?.length ?? 0) > 0 || relatedIds(context?.related).length > 0) ? {
        broader: [], narrower: [], related: relatedIds(context?.related), conflicts: [],
        supersedes: [...(context?.supersedes ?? [])], superseded_by: [],
      } : undefined,
      pinned: context?.pinned === true && !pinRequested ? true : undefined,
      pinned_tier: pinRequested ? undefined : context?.pin_tier,
      pinned_priority: pinRequested ? undefined : context?.pinned_priority,
      // Measurement context — present only when the caller supplies it.
      measured_under: this._validatedMeasuredUnder(context),
    }
    // Echo marker for extracted expiry — mirrors the learn() stamping so the
    // remote-routed MCP response can confirm the parse too.
    //
    // The routing-decision marker is stamped here rather than by each caller:
    // both write paths run through this constructor, so they agree by
    // construction (test/write-path-consolidation.test.ts and
    // test/leak-surface.test.ts hold this).
    //
    // Unlike every other marker it is unconditional: "the caller named it" is
    // as much an answer as "the router guessed it", and a field present on only
    // some writes cannot be read as an answer on the rest.
    ;(shape as any).structured_data = {
      ...(structured ?? {}),
      ...(validity.extracted
        ? { _expiry_extracted: { valid_until: validity.extracted.valid_until, phrase: validity.extracted.phrase } }
        : {}),
      _scopeSource: scopeSource,
      // Agent pinning: stored unpinned, the request kept for the owner.
      ...(pinRequested ? {
        pin_request: buildPinRequest(context?.actor ?? this._defaultActor, 'learn', {
          tier: context?.pin_tier, priority: context?.pinned_priority, requested_at: now,
        }),
      } : {}),
    }
    return shape
  },

  async _learnAsyncDeps(): Promise<LearnAsyncDeps> {
    const remoteOnly = !!this._remoteOnly
    const deps = await this._learnAsyncDepsAll()
    if (!remoteOnly) return deps
    // remote-only: no LLM UPDATE/MERGE decisions and no
    // similarity pass. Those rewrite rows by id and record statements in the
    // local history; here every item is a hash-checked ADD sent to the team.
    // No write-time reinforcement there either: matches are team rows.
    return { ...deps, isLlmAvailable: () => false, similarityScores: undefined, reinforce: undefined, queueParaphrases: undefined }
  },

  async _learnAsyncDepsAll(): Promise<LearnAsyncDeps> {
    return {
      now: () => this._now(),
      // Only a hit the writer can persist is a NOOP; a pack /
      // readonly / other-remote match falls through to learn(), which stores
      // the write and notes the match in history.
      sameReaders: (row: Engram, context?: LearnContext) => readersKey(row) === this._readersKeyOf(context),
      hashDedup: async (statement: string, scope?: string, context?: LearnContext) => (await this._firstPersistableHit(
        await this._writeDedupCorpus(scope ?? ''), this._hashDedupPredicate(statement, scope, this._readersKeyOf(context)), scope,
      )).hit,
      // remote:false — dedup queries are DERIVED FROM STATEMENTS. With the
      // remote leg on, every plur_learn would fire statement-derived POSTs to
      // all hosts, and a namespaced remote row could silently suppress a local
      // write as a "dedup match". Dedup is a local decision.
      //
      // These results are the LLM/cosine candidates learnAsync may
      // NOOP/UPDATE/MERGE into, so only rows the writer can persist are
      // offered. A pack / readonly / other-scope remote-cache row is dropped; with nothing left the write is an
      // ADD through learn(), which notes an exact match in history only.
      // learnAsync keeps only candidates in the requested scope, so each row
      // is judged against its own scope (== the writer's when one is given).
      recallHybrid: async (query: string, options?: { limit?: number }) =>
        this._persistableCandidates(await this.withoutWithheld(await this.recallHybrid(query, { ...options, remote: false, include_replaced: true, [OWN_READ]: true } as RecallOptions))),
      recall: async (query: string, options?: { limit?: number }) =>
        this._persistableCandidates(await this.withoutWithheld(await this.recall(query, { ...options, remote: false, include_replaced: true, [OWN_READ]: true } as RecallOptions))),
      learn: (statement: string, context?: LearnContext) => this.learn(statement, context),
      // learnBatch uses this instead of `learn` so remote-scope writes
      // await the server push and return the server-assigned id. See LearnAsyncDeps.learnRouted.
      learnRouted: (statement: string, context?: LearnContext) => this.learnRouted(statement, context),
      getById: (id: string) => this.getById(id),
      store: this._primaryStore,
      engramsPath: this.paths.engrams,
      rootPath: this.paths.root,
      dedupConfig: this.config.dedup ?? {},
      // Local similarity for the no-LLM dedup path. Scores the already
      // fetched candidates rather than the corpus, and reuses the embedding
      // cache, so this costs one query embedding and no API call. Returns []
      // when the embedder is unavailable, which the caller reads as
      // "similarity did not run" rather than "nothing was similar".
      similarityScores: async (statement: string, candidates: Engram[]) => {
        if (candidates.length === 0) return []
        const { embeddingSearchWithScores } = await import('../embeddings.js')
        const scored = await embeddingSearchWithScores(
          candidates,
          statement,
          candidates.length,
          this.paths.root,
        )
        return scored.map(s => ({ id: s.engram.id, score: s.score }))
      },
      isLlmAvailable: () => this._isLlmDedupAvailable(),
      recordLlmSuccess: () => this._recordLlmSuccess(),
      recordLlmFailure: () => this._recordLlmFailure(),
      syncIndex: () => this._syncIndex(),
      offendingHitsForScope: (statement: string, scope: string) => this._offendingHitsForScope(statement, scope),
      admit: (statement: string, context?: LearnAsyncContext) => {
        const content = learnContextContent(context)
        const admitted = this._admitWrite({
          operation: 'learn', caller: 'plur.learnAsync', statement, fields: content, visibility: context?.visibility,
          inferred: context?.claim_class === 'inferred',
        })
        return {
          statement: admitted.statement!,
          context: admitted.fields !== content && context ? { ...context, ...(admitted.fields as Partial<LearnAsyncContext>) } : context,
        }
      },
      sendsToServer: (scope: string) => this._resolveRemoteStoreForScope(scope) !== null,
      // An UPDATE onto a locked memory waits in the review queue the
      // user already resolves (tension records, plur_tensions).
      openReview: async (pair: TensionPair) => (await this.recordTensions([pair])).records[0]?.id,
      holdAsDraft: async (id: string) => {
        const e = await this.rowForChange(id)
        if (e && e.commitment !== 'draft') await this.updateEngram({ ...e, commitment: 'draft' })
      },
      // An exact restatement goes through the routed write, whose
      // duplicate path reinforces (the same code learn() and plur_learn use).
      reinforce: async (hit: Engram, statement: string, context?: LearnContext) => {
        if (!this._reinforceExactEnabled(context)) return null
        if (!this._reinforceEligible(hit, context?.scope ?? hit.scope)) return null
        const engram = await this.learnRouted(statement, context)
        const decision: 'REINFORCE' | 'NOOP' | 'ADD' = this.reinforcementOf(engram)
          ? 'REINFORCE'
          : (engram.write_count ?? 1) > 1 ? 'NOOP' : 'ADD'
        return { engram, decision }
      },
      queueParaphrases: (engram: Engram, neighbours: Array<{ id: string; score: number; scope?: string }>, context?: LearnContext) => {
        if (!this._reinforceExactEnabled(context)) return
        this._queueParaphrases(engram.id, engram.scope, neighbours)
      },
    }
  },

  async learnAsync(statement: string, context?: LearnAsyncContext): Promise<LearnAsyncResult> {
    this._assertWritable()
    // remote-only: fill/refuse the scope up front, so the LLM dedup pass only
    // ever compares against (and merges into) the folder's team scope.
    if (this._remoteOnly) context = this._remoteOnlyContext(context)
    const { learnAsync: learnAsyncImpl } = await import('../learn-async.js')
    return learnAsyncImpl(await this._learnAsyncDeps(), statement, this._canonicalLearnContext(context))
  },

  async learnBatch(statements: Array<{ statement: string; context?: LearnAsyncContext }>, llm?: LlmFunction, opts?: { maxLlmCalls?: number }): Promise<LearnBatchResult> {
    this._assertWritable()
    // remote-only: every item is checked BEFORE any is written, so a refused
    // item never leaves the batch half-applied.
    if (this._remoteOnly) statements = statements.map(s => ({ ...s, context: this._remoteOnlyContext(s.context) }))
    const { learnBatch: learnBatchImpl } = await import('../learn-async.js')
    return learnBatchImpl(
      await this._learnAsyncDeps(),
      statements.map(s => ({ ...s, context: this._canonicalLearnContext(s.context) })),
      llm,
      opts,
    )
  },
}
