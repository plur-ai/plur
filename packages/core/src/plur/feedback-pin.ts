import { FORGOTTEN_TEXT } from '../withheld-text.js'
import { staysHere } from '../may-leave.js'
import { hasRestrictedReaders, READERS_STAY_REASON } from '../readers.js'
import { isLockedMemoryError, isOwnerLocked, lockedForgetError, meaningChange } from '../locked.js'
import { computeContentHash, isHashable } from '../content-hash.js'
import { namespaceEngramId, parseNamespacedId, storePrefix } from '../engrams.js'
import { applyFeedbackSignal, givenRatings, type FeedbackSource } from '../feedback.js'
import { findLatestInjectionFor, injectionMemories, isInjectionId } from '../history.js'
import { Plur } from '../index.js'
import { DEFAULT_PINNED_HARD_RATIO, estimateTokens, isHardPinned, pinnedHardCap } from '../inject.js'
import { logger } from '../logger.js'
import type { Engram } from '../schemas/engram.js'
import { assertScopeNamesATarget, isLocalOnlyScope } from '../scope-target.js'
import { isScopeWithin } from '../scope-util.js'
import { applyRepairedFields, refusalError, WriteRefusedError, type WriteAdmission } from '../write-gate.js'
import { randomUUID } from 'crypto'
import { computeRecordHashV1 } from '../session-manifest.js'
import { resolveScopeTarget, ScopeConflictError } from '../store-resolver.js'
import { FEEDBACK_SOURCE_CAPABILITY, isFileStoreRow, PrivateEngramNotSentError, RemoteStore } from '../store/remote-store.js'
import { REMOTE_PROBE_TIMEOUT_MS } from './helpers.js'
import { type MutationOutcome } from './types.js'

/** What a remote push carries (minus scope and key); volatile local state is left out so a no-op update keeps its key. */
export function pushedContentSignature(engram: Engram): string {
  const e = engram as any
  return JSON.stringify([
    e.statement, e.domain, e.type, e.tags, e.pinned, e.rationale, e.commitment,
    e.temporal, e.valid_from, e.valid_until, e.relations?.supersedes, e.supersedes,
    e.locked_reason, e.source, e.provenance, e.measured_under, e.knowledge_anchors,
    e.dual_coding, e.attribution, e.claim_class, e.structured_data?._scopeSource,
  ])
}

import { reviseWrite, withdrawHeld, withdrawSent, type QueuedWrite } from '../outbox-write.js'
import { ExtensionRefusedError } from '../extensions/refused.js'
import { EXTENSION_DATA_CAP_BYTES } from '../extensions/report.js'
import { heldBy, isRemoval, updateOperation } from './write-pass.js'
import { type PinActor, PinDeniedError, asPinRequested, buildPinRequest, isPinEscalation, isPinTransition, pinEscalationDenied, withoutPinRequest } from '../pin-policy.js'
import { DEFAULT_INJECTION_BUDGET } from '../schemas/config.js'
export interface FeedbackPinMethods {
  /**
   * Update feedback_signals and adjust retrieval_strength. Searches primary, stores, then packs.
   * `options.store` routes directly ("primary" or a remote scope); without it, an id present both
   * locally and in a warmed remote cache is an error — the caller must disambiguate.
   * `options.source: 'auto'` (hook-inferred) adjusts ranking only, never `commitment`; it is
   * sent only to remotes advertising `feedback.source` in `/me`, and never dials a cold remote.
   * `options.injectionId` is the `injection_id` of the recall or injection the rating is about:
   * the outcome is recorded against that one, not the latest that held the memory.
   */
  feedback(id: string, signal: 'positive' | 'negative' | 'neutral', options?: FeedbackOptions): Promise<MutationOutcome>
  /** @deprecated Name the store in the options: `{ store }`. */
  feedback(id: string, signal: 'positive' | 'negative' | 'neutral', scope?: string, options?: FeedbackOptions): Promise<MutationOutcome>

  /** @internal */
  _feedback(id: string, signal: 'positive' | 'negative' | 'neutral', scope: string | undefined, options: FeedbackOptions | undefined, warnings: string[], rated: { injectionId?: string }): Promise<MutationOutcome>

  /**
   * Log an injection_outcome event linking a feedback verdict to the
   * co_injection event the engram came from. Only positive/negative
   * verdicts are outcomes — "ignored" is the absence of an outcome, so
   * neutral signals and feedback on never-injected engrams write nothing.
   * Link resolution: the injection the caller named, else the in-process map,
   * then a bounded history scan for injections logged by another process
   * (hook-inject, CLI). Returns the injection the outcome was linked to.
   */
  /** @internal */
  _logInjectionOutcome(engramId: string, signal: 'positive' | 'negative' | 'neutral', source?: FeedbackSource, injectionId?: string): string | undefined

  /**
   * Save extracted meta-engrams, skipping ids that already exist. Each one goes
   * through the write gate like any other save:
   *  - a credential in the statement or in any field THROWS unless `config.allow_secrets`;
   *  - so does a statement that is empty after normalising or over the size limit;
   *  - instruction-override text skips that one meta-engram (`injection_refused`);
   *  - content the scope's sensitivity policy holds back is DEMOTED to
   *    local/private and stamped with `_demoted{from,to,patterns}`.
   */
  saveMetaEngrams(metas: Engram[]): Promise<{ saved: number; skipped: number; injection_refused?: string[]; extension_refused?: string[] }>

  /**
   * The write gate for an update of a row that is already stored. Only what
   * the update changes is judged: a new statement is normalised and held to
   * the empty and size rules, and a credential in the new statement or in any
   * changed field refuses the update. A row whose text is untouched (a pin, a
   * counter, a scope move) is not re-judged, so a memory stored before a rule
   * existed can still be updated. Returns the row to store.
   */
  /** @internal */
  _admitUpdate(updated: Engram, stored: Engram): Engram

  /**
   * Update an existing engram by ID. Returns true if it was found and written,
   * false if no local or writable remote store holds it.
   *
   * A remote-routed update is awaited and its outcome reported, so a `true`
   * means the write happened. {@link updateEngramAsync} is the same operation
   * returning the written engram.
   */
  updateEngram(updated: Engram, options?: { actor?: PinActor; ownerConfirmed?: boolean }): Promise<boolean>

  /**
   * @deprecated Use {@link updateEngram}, which also awaits the remote PATCH.
   * This differs only in returning the written engram (the server-authoritative
   * view for a remote hit) instead of a boolean.
   */
  updateEngramAsync(updated: Engram, options?: { actor?: PinActor; ownerConfirmed?: boolean }): Promise<Engram | null>

  /** @internal */
  _updateEngramReturning(updated: Engram, options?: { actor?: PinActor; ownerConfirmed?: boolean }): Promise<Engram | null>

  /**
   * When an update changes the scope of a row still queued for a remote (`_outbox`):
   *   - new scope local-family → pending delivery cancelled;
   *   - new scope has a writable URL store → `_outbox` retargeted (attempts reset);
   *   - no or only readonly store → cancelled with a warning;
   *   - scope claimed by two servers → refused (ScopeConflictError) before any write.
   * `_outbox` and `_retireRemote` are read from the STORED row, never the caller's
   * object, which could otherwise direct a push or remote DELETE. Mutates `toWrite`.
   */
  /** @internal */
  _reconcileQueuedScope(stored: Engram, toWrite: Engram): void

  /**
   * Toggle the always-load (pinned) flag for an engram.
   *
   * Returns the updated engram on success, `null` if it is not found in the
   * local primary store or in any writable remote. The remote PATCH is awaited
   * and the real engram returned — {@link setPinnedAsync} is the same call.
   */
  setPinned(id: string, pinned: boolean, options?: { scope?: string; actor?: PinActor; reason?: string }): Promise<Engram | null>

  /**
   * @deprecated Use {@link setPinned}, which also awaits the remote PATCH.
   * This is an alias of it.
   */
  setPinnedAsync(id: string, pinned: boolean, options?: { scope?: string; actor?: PinActor; reason?: string }): Promise<Engram | null>

  /** List engrams that have pinned: true. */
  listPinned(): Promise<Engram[]>

  /**
   * Token cap of the HARD pinned tier at write time (pinned two-tier model):
   * `injection.pinned_hard_ratio` of the same quota {@link pinnedQuota}
   * enforces. The ratio is bounded to [0, 1], so the hard tier can never
   * exceed the pinned quota. Default: 0.5 × 1000 = 500 tokens.
   */
  hardTierCap(): number

  /**
   * Refuse a write that would GROW the hard pinned tier past {@link hardTierCap} — the one
   * check every hard-tier write path uses. MUST be called holding the primary store lock
   * (a cap is a read-modify-write on a shared total). Cost is `estimateTokens` over the
   * engram as committed, matching injection. Remote rows count only as far as their cache
   * holds them, so injection enforces the cap again (`fillTokenBudget`, `hard-tier-cap`).
   * @param pendingTokens hard-tier tokens accepted earlier in the same locked batch.
   * @returns the candidate's cost if it counts toward the tier, else 0.
   */
  /** @internal */
  _assertHardTierFits(candidate: Engram, pendingTokens?: number): Promise<number>

  /**
   * Pinned-budget accounting.
   *
   * `pinned` is an "always-load flag", so injection must not silently evict
   * pinned engrams to fit the budget. Instead the quota is checked at pin
   * time, where a human is present to decide: over quota, the user unpins
   * something or raises the limit.
   */
  pinnedQuota(candidateId?: string, options?: { scope?: string }): Promise<{
    quota: number
    used: number
    free: number
    count: number
    over: boolean
    /** Pinned engrams, most-expendable first — the unpin suggestion order. */
    entries: Array<{ id: string; statement: string; cost: number; net_feedback: number; last_accessed: string | null }>
    /** Set when `candidateId` names a not-yet-pinned engram: what pinning it would cost. */
    candidate?: { id: string; cost: number; would_be: number; fits: boolean }
  }>

  /**
   * Recompute `content_hash` for primary-store engrams whose hash no longer describes
   * their statement. Read-only unless `apply` is set.
   * - Goes through `_withStoreLock` and `_loadTargeted`/`_updateEngrams`: an unlocked
   *   load-mutate-save would silently lose a concurrent append.
   * - Primary store, not `list()`: packs are not ours, and retired rows' hashes matter too.
   * - Reports STALE (actively wrong) and MISSING (inert) separately; UNHASHABLE statements
   *   (normalize to empty, so all share one hash) are listed and skipped.
   */
  repairContentHashes(opts?: { apply?: boolean }): Promise<{
    scanned: number
    stale: Array<{ id: string; statement: string }>
    missing: Array<{ id: string; statement: string }>
    unhashable: Array<{ id: string; statement: string }>
    repaired: number
  }>
}

/** A payload as the hooks get it: a JSON copy within the size limit. */
function outcomePayload(value: unknown): unknown {
  const json = JSON.stringify(value)
  if (json === undefined || Buffer.byteLength(json) > EXTENSION_DATA_CAP_BYTES) throw new TypeError(`plur.feedback: payload must be JSON of at most ${EXTENSION_DATA_CAP_BYTES} bytes`)
  return JSON.parse(json)
}

/** Which store holds the memory: "primary", or the scope of a configured store. */
export interface StoreOption {
  store?: string
  /** @deprecated Use `store`. */
  scope?: string
}

/** The store a call names, under either name. */
export function namedStore(options: StoreOption | undefined, call: string): string | undefined {
  if (options?.store !== undefined && options.scope !== undefined && options.store !== options.scope) {
    throw new TypeError(`${call}: store and scope name two different stores. Pass store only.`)
  }
  return options?.store ?? options?.scope
}

export interface FeedbackOptions extends StoreOption {
  source?: FeedbackSource
  /** The `injection_id` of the recall or injection this rating is about. */
  injectionId?: string
  /** Opaque values for extensions. */
  hints?: Record<string, unknown>
  /** What is known about the outcome besides the rating, for extensions' `outcome` hooks: JSON, at most 8 KB. Not stored. */
  payload?: unknown
}

export const feedbackPinMethods: FeedbackPinMethods & ThisType<Plur> = {
  async feedback(id: string, signal: 'positive' | 'negative' | 'neutral', scopeOrOptions?: string | FeedbackOptions, more?: FeedbackOptions): Promise<MutationOutcome> {
    this._assertWritable()
    const options = typeof scopeOrOptions === 'object' && scopeOrOptions !== null ? scopeOrOptions : more
    const scope = scopeOrOptions === undefined || scopeOrOptions === options ? namedStore(options, 'plur.feedback') : scopeOrOptions as string
    const warnings: string[] = []
    const rated: { injectionId?: string } = {}
    const payload = options?.payload === undefined ? undefined : outcomePayload(options.payload)
    const named = options?.injectionId
    if (named !== undefined) {
      if (typeof named !== 'string' || !isInjectionId(named)) throw new TypeError(`plur.feedback: not an injection id: ${JSON.stringify(named)}. Pass the injection_id a recall or an injection returned.`)
      const given = injectionMemories(this.paths.root, named, this._now())
      if (given && !given.includes(id)) warnings.push(`${id} was not among the memories of ${named}, so the rating counts but is not linked to it.`)
      else rated.injectionId = named
    }
    const outcome = await this._feedback(id, signal, scope, options, warnings, rated)
    // Extensions see a rating and cannot refuse one: whatever happens to them
    // here, it is recorded.
    try {
      const pass = await this._writePass({ hints: options?.hints })
      if (pass) {
        const row = await this.rowForChange(id)
        if (row) pass.committed('feedback', row)
        if (rated.injectionId) pass.outcome({ injectionId: rated.injectionId, engramId: id, signal, source: options?.source ?? 'explicit', ...(payload !== undefined ? { payload } : {}) })
      }
    } catch (err) {
      logger.warning(`[plur] extensions were not told about the rating of ${id}: ${(err as Error).message}`)
    }
    return outcome
  },

  async _feedback(id: string, signal: 'positive' | 'negative' | 'neutral', scope: string | undefined, options: FeedbackOptions | undefined, warnings: string[], rated: { injectionId?: string }): Promise<MutationOutcome> {
    await this._remoteOnlyRefuseLocalRow(id, 'Rating', scope)
    const linked = (): void => { rated.injectionId = this._logInjectionOutcome(asGiven, signal, options?.source, options?.injectionId === undefined ? undefined : rated.injectionId ?? '') }
    // The id as the caller gave it: injection records are keyed by the form
    // the agent was shown, which may be the old three-letter one.
    const asGiven = id
    const auto = options?.source === 'auto'
    const applyOpts = auto ? { source: 'auto' as const } : {}
    const sourceData = auto ? { source: 'auto' as const } : {}
    const refuseRemote = (where: string): never => {
      throw new Error(
        `Automatic feedback is not sent to this remote store: ${id} is in "${where}", whose server does not `
        + `advertise the "${FEEDBACK_SOURCE_CAPABILITY}" capability. Rate it with plur_feedback to send an explicit signal.`,
      )
    }
    // Only a capable server may receive an automatic verdict.
    const remoteAccepts = async (driver: RemoteStore): Promise<boolean> =>
      !auto || await driver.hasCapability(FEEDBACK_SOURCE_CAPABILITY)
    const remoteOpts = auto ? { source: 'auto' as const } : undefined

    if (scope !== undefined && (typeof scope !== 'string' || scope.trim() === '')) {
      throw new TypeError('plur.feedback: scope must be a non-empty string')
    }
    // Pick up out-of-process config edits so a store registered after
    // startup is not rejected as unknown by the validation below — mirrors
    // rescope() and forget().
    if (scope) this.reloadConfigIfChanged()

    // Scope-targeted routing: when the caller knows which store the engram
    // lives in, route directly and skip the first-match-wins walk.
    if (scope && scope !== 'primary') {
      // The resolver's entry: exact match, and a scope two
      // servers claim is refused before either is asked.
      const entry = this._scopedUrlEntry(scope, 'nothing was rated')
      if (entry) {
        if (entry.readonly === true) throw new Error('Engram is in a readonly store')
        const serverId = this._stripForScope(id, entry.scope)
        const driver = this._getRemoteDriver({ url: entry.url!, token: entry.token, scope: entry.scope })
        if (!(await remoteAccepts(driver))) refuseRemote(entry.scope ?? entry.url!)
        const remoteEngram = await driver.getById(serverId)
        if (!remoteEngram) throw new Error(`Engram "${id}" not found in store "${scope}"`)
        await driver.feedback(serverId, signal, remoteOpts)
        try {
          this._appendHistory({
            event: 'feedback_received',
            engram_id: id,
            timestamp: this._now().toISOString(),
            data: { signal, routed_to: 'remote', scope, ...sourceData },
          })
        } catch (err) {
          logger.warning(
            `[plur] feedback on ${id} was applied remotely but its history record could not be written: ` +
            `${(err as Error).message}. Do not retry — the signal is already counted.`,
          )
        }
        linked()
        return { warnings }
      }
      // No URL-backed store carries this scope. Falling through would skip the
      // `if (!scope)` ambiguity guard below (`scope` is truthy), so a MISTYPED
      // scope would silently restore first-match-wins. Validate that the scope
      // names something, following rescope().
      assertScopeNamesATarget(scope, this.config.stores ?? [], 'rate in', 'rate the LOCAL engram')
    }

    // A namespaced id acts on the one store it names.
    if (!scope) id = await this._resolveNamespacedId(id, 'rate')

    // Try primary engrams first
    // Collision probe OUTSIDE the store lock, bounded per store —
    // the same walk forget() runs, read the same way except that "cannot
    // tell" goes ahead with a warning: a mis-targeted rating is recoverable.
    // An automatic signal never waits on the network (a cold cache reads as
    // no collision; it moves strength one step and never commitment).
    let probedOutsideLock = false
    if (!scope && this._hasUrlStore()) {
      const pre = (await this._loadTargeted([id])).find(e => e.id === id)
      if (pre) {
        this._decideFeedbackProbes(id, await this._probeIdCollisions(id, { skipLive: auto }), warnings)
        probedOutsideLock = true
      }
    }
    const found = await this._withStoreLock(this.paths.engrams, async () => {
      // Targeted read: rating one engram is a lookup by primary key,
      // not a reason to materialise the corpus. A miss still means "not in the
      // primary store" and still falls through to the secondary stores below.
      const engrams = await this._loadTargeted([id])
      const engram = engrams.find(e => e.id === id)
      if (!engram) return false

      // Ambiguity guard: without a scope, refuse when the bare id also exists remotely —
      // a wrong-target write looks like a correct one. Peek the cache first, probe live only
      // when it is cold. Unlike forget(), an unreachable store only warns: a mis-targeted
      // rating is recoverable. Only rows that appeared since the pre-lock probe are probed here.
      if (!scope && !probedOutsideLock) {
        this._decideFeedbackProbes(id, await this._probeIdCollisions(id, { skipLive: auto }), warnings)
      }

      applyFeedbackSignal(engram, signal, this._now().toISOString().slice(0, 10), applyOpts)

      // Incremental write: only the rated engram changed.
      await this._updateEngrams(engrams, [engram])
      await this._syncIndex()
      // The counter has already changed on disk. Rejecting the call on a history
      // failure would make a retry apply the signal a SECOND time, so log and
      // continue: the mutation committed.
      try {
        this._appendHistory({
          event: 'feedback_received',
          engram_id: id,
          timestamp: this._now().toISOString(),
          data: { signal, ...sourceData },
        })
      } catch (err) {
        logger.warning(
          `[plur] feedback on ${id} was applied but its history record could not be written: ` +
          `${(err as Error).message}. Do not retry — the signal is already counted.`,
        )
      }
      return true
    })

    if (found) {
      linked()
      return { warnings }
    }

    // scope: "primary" means local-only — do not try secondary or remote stores
    if (scope === 'primary') {
      throw new Error(`Engram "${id}" not found in primary store`)
    }

    // Try configured stores (namespaced IDs)
    const storeInfo = await this._findEngramStore(id)
    if (storeInfo && storeInfo.path !== this.paths.engrams) {
      if (storeInfo.readonly) {
        throw new Error('Engram is in a readonly store')
      }
      // Under the SECONDARY store's own lock, as on the primary store: without
      // it two processes rating the same team engram could both load, increment
      // and write back, losing one increment, and a whole-file replace would
      // delete anything the other process added in between.
      // Returns whether the engram was found and handled here; a miss falls
      // through to the remote-store search below.
      const handled = await this._withStoreLock(storeInfo.path, async () => {
      // Must load fresh (not cached) since we're about to mutate and write back
      const storeEngrams = await this._storeAt(storeInfo.path).load()
      const engram = storeEngrams.find(e => e.id === storeInfo.originalId)
      if (engram) {
        applyFeedbackSignal(engram, signal, this._now().toISOString().slice(0, 10), applyOpts)
        await this._writeEngrams(storeInfo.path, storeEngrams)
        await this._syncIndex()
        linked()
        return true
      }
      return false
      })
      if (handled) return { warnings }
    }

    // Check remote stores — the engram may live on an enterprise server.
    //
    // Same local-only guard as forget()'s: `feedback(id, signal, 'primary')`
    // on an id absent locally must not rate a REMOTE engram.
    // An explicit scope the resolver keeps local (a path store, or the local
    // store a personal scope selects) is local too.
    if (scope && (isLocalOnlyScope(scope, this.config.stores ?? [])
      || resolveScopeTarget(scope, this.config.stores ?? []).kind === 'local')) {
      throw new Error(
        `Engram not found in the local store: ${id} (scope: "${scope}"). `
        + `That scope names a local target, so no remote store was searched. `
        + `Omit scope to search everywhere, or pass the remote scope to target it directly.`,
      )
    }
    // The ID may be prefixed (ENG-GPL-...) from _loadAllEngrams namespacing.
    // Strip the prefix before querying the remote server.
    /** Stores this walk could not reach — so "not found" can say so. */
    const unverifiedStores: string[] = []
    for (const entry of (this.config.stores ?? [])) {
      if (!entry.url) continue
      // remote-only: a personal or non-team url store is out of reach.
      if (this._remoteOnly && !this._remoteOnlyWalkAllows(entry.scope, scope)) continue
      // An explicit scope names its store exactly: the walk never
      // rates a row of a store that does not claim that scope.
      if (scope && entry.scope !== scope) continue
      const serverId = this._stripRemotePrefix(id, entry.scope)
      // A bare id names no store: one this folder sends nothing to on its own is not asked.
      if (!scope && serverId === id && this._withholdsServer(entry.url)) continue
      // Automatic feedback: a server that does not advertise
      // `feedback.source` is skipped before any engram lookup is spent on it.
      if (auto && !(await remoteAccepts(this._getRemoteDriver({ url: entry.url, token: entry.token, scope: entry.scope })))) continue
      if (entry.readonly === true) {
        const roDriver = this._getRemoteDriver({ url: entry.url, token: entry.token, scope: entry.scope })
        const roFound = await roDriver.getById(serverId)
        if (roFound && this._rowInStore(roFound, entry)) throw new Error('Engram is in a readonly store')
        continue
      }
      const driver = this._getRemoteDriver({ url: entry.url, token: entry.token, scope: entry.scope })
      // The team store's host may also hold personal rows under the same token:
      // act on a bare id only when its row there is in a team scope.
      if (this._remoteOnly && !(await this._remoteRowOwnedByTeam(driver, this._stripRemotePrefix(id, entry.scope)))) continue
      // OWNERSHIP is decided by `existsById`, not `getById`: `getById` returns
      // null on a timeout, 5xx or auth rejection as well as a genuine 404, so it
      // cannot tell "this store does not have it" from "could not ask". Deciding
      // which store owns an id is deciding whether to act.
      let owns: boolean
      try {
        // Bounded like the collision probe: a hanging store
        // costs seconds, not the driver's 30 s, per store.
        owns = await driver.existsById(serverId, { signal: AbortSignal.timeout(REMOTE_PROBE_TIMEOUT_MS) })
      } catch (err) {
        // Could not tell. Feedback's established policy is to proceed rather
        // than refuse — a mis-targeted rating is recoverable and rating is a
        // hot path — but the store is COUNTED, so the message below cannot
        // claim knowledge this walk does not have.
        unverifiedStores.push(entry.scope ?? entry.url!)
        logger.warning(
          `[plur] could not reach "${entry.scope ?? entry.url}" while looking for ${id} `
          + `(${(err as Error).message}) — it may hold this engram.`,
        )
        continue
      }
      if (!owns) continue
      const found = await driver.getById(serverId)
      // Another store's row on the same server is not this store's to rate.
      if (found && !this._rowInStore(found, entry)) continue
      if (found && !scope) await this._mayChangeRemoteRow(entry, driver, id, 'rate', found)
      if (found) {
        await driver.feedback(serverId, signal, remoteOpts)
        // Same reasoning as the local path: the remote already counted it.
        try {
          this._appendHistory({
            event: 'feedback_received',
            engram_id: id,
            timestamp: this._now().toISOString(),
            data: { signal, routed_to: 'remote', ...sourceData },
          })
        } catch (err) {
          logger.warning(
            `[plur] feedback on ${id} was applied remotely but its history record could not be ` +
            `written: ${(err as Error).message}. Do not retry — the signal is already counted.`,
          )
        }
        linked()
        return { warnings }
      }
    }

    // Search pack engrams by scanning pack directories
    await this._feedbackPack(id, signal, unverifiedStores, applyOpts)
    linked()
    return { warnings }
  },

  _logInjectionOutcome(engramId: string, signal: 'positive' | 'negative' | 'neutral', source?: FeedbackSource, injection?: string): string | undefined {
    // An empty name: the caller named an injection this memory was not part of.
    if (injection === '') return undefined
    if (signal === 'neutral') return injection
    try {
      const injectionId = injection ?? this._lastInjectionByEngram.get(engramId)
        ?? findLatestInjectionFor(this.paths.root, engramId, undefined, this._now())?.injection_id
      if (!injectionId) return undefined
      this._appendHistory({
        event: 'injection_outcome',
        engram_id: engramId,
        timestamp: this._now().toISOString(),
        data: { injection_id: injectionId, signal, ...(source === 'auto' ? { source } : {}) },
      })
      return injectionId
    } catch { return undefined /* best-effort — outcome logging must never break feedback */ }
  },

  async saveMetaEngrams(metas: Engram[]): Promise<{ saved: number; skipped: number; injection_refused?: string[]; extension_refused?: string[] }> {
    this._assertWritable()
    this._remoteOnlyRefuseLocalStore('Saving meta-engrams (they are written to the personal store)')
    const pass = await this._writePass()
    const extensionRefused: string[] = []
    const stored: Engram[] = []
    return await this._withStoreLock(this.paths.engrams, async () => {
      const engrams = await this._primaryStore.load()
      const existingIds = new Set(engrams.map(e => e.id))
      let saved = 0
      let skipped = 0
      const injectionRefused: string[] = []
      // Hard-tier tokens accepted earlier in this batch; listPinned cannot see
      // them until the batch is written.
      let pendingHard = 0
      for (const meta of metas) {
        if (existingIds.has(meta.id)) {
          skipped++
          continue
        }
        // The write gate, on the whole meta memory (the statement and every
        // other field) at its scope. A meta memory is model-inferred, so
        // instruction-override text is refused too (security audit
        // 2026-11-06): that one is skipped, not thrown. An extension's write
        // hook attaches after this call and sees normalised text.
        const scope = meta.scope ?? 'global'
        const contextFields = this._engramContextFields(meta)
        const admission = this.admitWrite({
          operation: 'meta', caller: 'plur.saveMetaEngrams',
          statement: meta.statement, fields: contextFields, visibility: meta.visibility, scope, inferred: true,
        })
        if (!admission.ok) {
          if (admission.code === 'injection') {
            logger.warning(
              `[plur] meta-engram ${meta.id} skipped: prompt injection pattern (${admission.pattern}) in a model-inferred statement.`,
            )
            injectionRefused.push(meta.id)
            skipped++
            continue
          }
          throw admission.code === 'credential'
            ? new WriteRefusedError({
              ...admission,
              reason: `Secret detected in meta-engram ${meta.id}: ${admission.pattern}. Use config.allow_secrets to override.`,
            })
            : refusalError(admission)
        }
        ;(meta as any).statement = admission.statement
        applyRepairedFields(meta as unknown as Record<string, unknown>, contextFields, admission.fields)
        // Model-inferred, so marked as such (ClaimClassSchema 'inferred').
        if ((meta as any).claim_class === undefined) (meta as any).claim_class = 'inferred'
        pendingHard += await this._assertHardTierFits(meta, pendingHard)
        // What the scope's sensitivity policy holds back (the gate's last
        // step): the meta memory is kept on this machine instead. The warning
        // is meta-specific, so `_guardExplicitUpdate` is not used here.
        const hits = admission.offending
        if (hits.length > 0) {
          const patterns = [...new Set(hits.map(h => h.pattern))].join(', ')
          logger.warning(
            `[plur] sensitive content (${patterns}) held back from shared scope "${scope}" ` +
            `in meta-engram ${meta.id} — demoted to local/private so it is not written to a ` +
            `shared store. Re-scope deliberately if this is a false positive.`,
          )
          ;(meta as any).scope = 'local'
          ;(meta as any).visibility = 'private'
          ;(meta as any).structured_data = {
            ...((meta as any).structured_data ?? {}),
            _demoted: { from: scope, to: 'local', patterns },
          }
        }
        let row = meta
        if (pass) {
          try { row = await pass.ask('learn', meta) } catch (err) {
            if (!(err instanceof ExtensionRefusedError)) throw err
            logger.warning(`[plur] meta-engram ${meta.id} skipped. ${err.message}`)
            extensionRefused.push(meta.id)
            skipped++
            continue
          }
        }
        engrams.push(row)
        stored.push(row)
        saved++
      }
      if (saved > 0) {
        await this._writeEngrams(this.paths.engrams, engrams)
        await this._syncIndex()
      }
      for (const row of pass ? stored : []) pass!.committed('learn', row)
      return {
        saved, skipped,
        ...(injectionRefused.length > 0 ? { injection_refused: injectionRefused } : {}),
        ...(extensionRefused.length > 0 ? { extension_refused: extensionRefused } : {}),
      }
    })
  },

  _admitUpdate(updated: Engram, stored: Engram): Engram {
    const before = stored as unknown as Record<string, unknown>
    const textChanged = updated.statement !== stored.statement
    const fields: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(updated as unknown as Record<string, unknown>)) {
      if (key === 'statement' || value == null) continue
      if (JSON.stringify(value) !== JSON.stringify(before[key])) fields[key] = value
    }
    if (!textChanged && Object.keys(fields).length === 0 && updated.visibility === stored.visibility) return updated
    const admitted = this._admitWrite({
      operation: 'update',
      caller: 'plur.updateEngram',
      ...(textChanged ? { statement: updated.statement } : {}),
      fields,
      ...(updated.visibility !== stored.visibility ? { visibility: updated.visibility } : {}),
    })
    if (admitted.changes.length === 0) return updated
    return { ...updated, ...admitted.fields, ...(textChanged ? { statement: admitted.statement! } : {}) } as Engram
  },

  async updateEngram(updated: Engram, options?: { actor?: PinActor; ownerConfirmed?: boolean }): Promise<boolean> {
    return (await this._updateEngramReturning(updated, options)) !== null
  },

  async updateEngramAsync(updated: Engram, options?: { actor?: PinActor; ownerConfirmed?: boolean }): Promise<Engram | null> {
    return await this._updateEngramReturning(updated, options)
  },

  async _updateEngramReturning(updated: Engram, options?: { actor?: PinActor; ownerConfirmed?: boolean }): Promise<Engram | null> {
    this._assertWritable()
    if (updated.statement === FORGOTTEN_TEXT) throw new Error(`${updated.id} is forgotten: this is the record a lookup gives of it, without its text, and it cannot be saved.`)
    await this._remoteOnlyRefuseLocalRow(updated.id, 'Updating')
    // Guards and routing below read the current config.
    this.reloadConfigIfChanged()
    // A namespaced id updates the one store it names: an
    // old-form id shared by several stores is resolved first, or refused.
    if (parseNamespacedId(updated.id, true)) {
      const resolved = await this._resolveNamespacedId(updated.id, 'update')
      if (resolved !== updated.id) updated = { ...updated, id: resolved }
    }
    // The scope-move twin check, BEFORE the lock: a live
    // probe must never hold the store lock.
    let scopeMoveChecked = false
    if (this._hasUrlStore() && typeof updated.scope === 'string' && this._isRemoteBackedScope(updated.scope)) {
      const pre = (await this._loadTargeted([updated.id])).find(e => e.id === updated.id)
      if (pre && this._isScopeMoveIntoRemote(pre.scope, updated.scope)) {
        // Only a positive "absent" from every store clears the move:
        // a hang or a rejected token is "cannot tell", and on
        // this path a wrong guess overwrites an unrelated local engram.
        const probes = await this._probeIdCollisions(updated.id)
        const present = probes.find(p => p.outcome === 'present')
        const unknown = probes.find(p => p.outcome !== 'absent' && p.outcome !== 'present')
        const twin = present
          ? `remote scope "${present.scope}" holds an engram with this id`
          : unknown
            ? `remote scope "${unknown.scope}" could not be checked for an engram with this id `
              + `(${unknown.outcome === 'auth_rejected' ? 'it rejected the token' : 'it could not be reached'}: ${unknown.detail ?? 'no answer'})`
            : this._idSeenRemotely(updated.id)
        if (twin) throw this._scopeMoveRefusal(updated, pre.scope, twin)
        scopeMoveChecked = true
      }
    }
    const pass = await this._writePass({ actor: options?.actor })
    // Local primary first.
    const localResult = await this._withStoreLock(this.paths.engrams, async () => {
      // Targeted read: resolving one engram by id.
      const engrams = await this._loadTargeted([updated.id])
      const idx = engrams.findIndex(e => e.id === updated.id)
      if (idx === -1) return null
      const recordBefore = `${engrams[idx].status ?? 'active'}:${computeRecordHashV1(engrams[idx])}`
      // A row still queued for a remote store that moves into a personal scope
      // takes the spelling a fresh write would (`_canonicalPersonalScope`, as
      // in learn), BEFORE the leak guard, so the guard scans the scope the
      // delivery is retargeted to.
      const storedRow = engrams[idx] as any
      if (storedRow.structured_data?._outbox && storedRow.status !== 'retired'
        && typeof updated.scope === 'string' && updated.scope !== storedRow.scope) {
        const canonical = this._canonicalPersonalScope(updated.scope)
        if (canonical !== updated.scope) updated = { ...updated, scope: canonical }
      }
      // Ambiguity guard. Ids are minted per store, so a team row the server
      // returned with a bare id (learnRouted's result, say) can share that id with
      // an unrelated local row, and local-first matching would write the team
      // content over it. Refused only on evidence of such a twin — checked before
      // the lock (live probe) or, for a row that appeared since, here without the
      // network. A plain scope move of a local engram with no twin goes through.
      if (!scopeMoveChecked && this._isScopeMoveIntoRemote(engrams[idx].scope, updated.scope)) {
        // No network under the lock: clear the move only when every store's
        // fresh cache positively answers "absent".
        const unchecked = (this.config.stores ?? []).find(e => !!e.url
          && this._remoteCacheAnswer(e, this._stripRemotePrefix(updated.id, e.scope)) !== 'absent')
        const twin = this._cachedTwinEvidence(updated.id)
          ?? (unchecked ? `remote scope "${unchecked.scope ?? unchecked.url}" could not be checked for an engram with this id` : null)
        if (twin) throw this._scopeMoveRefusal(updated, engrams[idx].scope, twin)
      }
      // The write gate, before anything else reads the new text. An
      // extension's write hook attaches after it and sees normalised text.
      updated = this._admitUpdate(updated, engrams[idx])
      // A locked memory is reworded, moved, unlocked or retired only with the
      // owner's confirmation, and an update cannot make another memory replace one.
      if (options?.ownerConfirmed !== true) {
        const change = isOwnerLocked(engrams[idx]) ? meaningChange(engrams[idx], updated) : null
        if (change) throw lockedForgetError(updated.id, `changing its ${change}`, this.paths.root)
        const had = engrams[idx].relations?.supersedes ?? []
        const replaces = (updated.relations?.supersedes ?? []).filter(id => !had.includes(id))
        if (replaces.length > 0) this._refuseLockedSupersede(replaces, await this._loadTargeted(replaces), options)
      }
      // Leak guard: local-resident → demote a sensitive update in place.
      // Scans context fields too, not just the statement.
      const demote = this._guardExplicitUpdate(updated.statement, updated.scope, false, this._engramContextFields(updated))
      // Stamp `updated_at` on the mutation path, not only on creation and
      // retirement; otherwise it equals `created_at` for edited engrams and reads
      // as authoritative.
      let toWrite = { ...(demote ? { ...updated, ...demote } : updated), updated_at: this._now().toISOString() }
      // Agent pinning: an update that turns the row into a pin
      // follows `pinning.agents` like learn does. Re-writing a row that is
      // already pinned is not a new pin and is never restricted.
      // A stronger pin on a row that is already pinned (higher priority,
      // hard tier) follows the same policy; a pin request cannot carry
      // it, so a restricted caller is refused.
      if (isPinEscalation(engrams[idx], toWrite)) {
        const decision = this._pinDecisionFor(options?.actor)
        if (decision !== 'allow') throw pinEscalationDenied(toWrite.id, 'update', decision)
      }
      if (isPinTransition(engrams[idx], toWrite)) {
        const decision = this._pinDecisionFor(options?.actor)
        if (decision === 'deny') throw new PinDeniedError(toWrite.id, 'update')
        if (decision === 'request') {
          toWrite = asPinRequested(toWrite, buildPinRequest(options?.actor ?? this._defaultActor, 'update', {
            tier: (toWrite as { pinned_tier?: 'hard' | 'soft' }).pinned_tier,
            priority: (toWrite as { pinned_priority?: number }).pinned_priority,
            requested_at: this._now().toISOString(),
          }))
        }
      }
      // A whole-engram update can set `pinned` and `pinned_tier` — a write path
      // that can produce a hard-tier engram, so it passes the same cap. Checked
      // before the queued-scope reconcile so a refused update has no side effects.
      await this._assertHardTierFits(toWrite)
      const retiresNow = isRemoval(engrams[idx], toWrite)
      // A memory that is no longer a draft is no longer held.
      if (heldBy(toWrite) && toWrite.commitment !== 'draft') {
        const { _held, ...rest } = (toWrite as any).structured_data
        toWrite = { ...toWrite, structured_data: rest } as typeof toWrite
      }
      // Extensions are asked about the row as it will be stored; not about
      // taking one away. A row still waiting to be sent has no held form:
      // the queue would send it. Nor has one the owner locked: a draft is not locked.
      const operation = updateOperation(engrams[idx], toWrite)
      if (pass && !retiresNow) toWrite = await pass.ask(operation, toWrite, { hold: !(toWrite as any).structured_data?._outbox && !storedRow.structured_data?._outbox && !isOwnerLocked(engrams[idx]) }) as typeof toWrite
      this._reconcileQueuedScope(engrams[idx], toWrite)
      engrams[idx] = toWrite
      // Incremental write: only the updated engram row changed.
      await this._updateEngrams(engrams, [toWrite])
      await this._syncIndex()
      // Every removal is explicit: an update that retires a row is a removal and
      // leaves the same trace forget() does (e.g. `plur_validate_meta` retiring a
      // failing meta-engram). Nothing when the row was already retired or its
      // status did not change.
      if (retiresNow) {
        try {
          this._appendHistory({
            event: 'engram_retired',
            engram_id: toWrite.id,
            timestamp: toWrite.updated_at,
            data: { reason: null, via: 'update' },
          })
        } catch { /* history is an audit trail, never a gate on the write */ }
      } else if (`${toWrite.status ?? 'active'}:${computeRecordHashV1(toWrite)}` !== recordBefore) {
        // A content edit through PLUR is recorded, so `plur verify` can tell it
        // from an edit made behind PLUR's back. Ids only; an update that moves only
        // usage counters writes nothing.
        try {
          this._appendHistory({
            event: 'engram_updated',
            engram_id: toWrite.id,
            timestamp: toWrite.updated_at,
            data: { via: 'update' },
          })
        } catch { /* history is an audit trail, never a gate on the write */ }
      }
      pass?.committed(retiresNow ? 'forget' : operation, toWrite)
      return toWrite
    })
    if (localResult) {
      if (localResult.status === 'retired' && !this._remoteOnly) for (const m of await this._dropForgottenText(localResult)) logger.warning(`[plur] update: ${m}`)
      return localResult
    }

    // Remote routing: awaited and reported — never fire-and-forget (a failure must not
    // read as success, a rejection must not crash the server, a 404 is not `true`).
    // A NAMESPACED id names its store(s): only those are candidates and a refusal is
    // thrown as-is. A BARE id walks every store, returning null/false rather than a fake
    // success (set-pinned-remote.test.ts). Shared short prefixes are disambiguated on the
    // full store scope; an unmatched hint keeps `namedBy`.
    const writableRemotes = (this.config.stores ?? []).filter(e => !!e.url && e.readonly !== true &&
      // remote-only: team stores only.
      (!this._remoteOnly || this._isDeliverableTeamScope(e.scope)))
    let namedBy = writableRemotes.filter(e => this._stripRemotePrefix(updated.id, e.scope) !== updated.id)
    if (namedBy.length > 1) {
      const stamp = (updated as any)._storeScope as string | undefined
      const byStamp = stamp ? namedBy.filter(e => e.scope === stamp) : []
      const byScope = typeof updated.scope === 'string' ? namedBy.filter(e => isScopeWithin(updated.scope, e.scope)) : []
      if (byStamp.length > 0) namedBy = byStamp
      else if (byScope.length > 0) namedBy = byScope
    }
    // An id namespaced to a configured store that is not among the writable
    // url stores — a readonly store, or a path store — is not theirs to patch;
    // walking them all would send another store's row content to whichever
    // writable server answered for the stripped id.
    const ns = parseNamespacedId(updated.id, true)
    if (namedBy.length === 0 && ns
      && (this.config.stores ?? []).some(e => typeof e.scope === 'string' && storePrefix(e.scope) === ns.prefix)) {
      return null
    }
    // remote-only: a bare id is sent only to the
    // store(s) serving the row's own scope, never first to another team
    // server that merely might hold the id.
    const walk = namedBy.length > 0 || !this._activeBinding()
      ? (namedBy.length > 0 ? namedBy : writableRemotes)
      : (() => {
          // The one store the shared resolver names for the row's scope, never
          // a parent-scope server that merely contains it.
          const target = typeof updated.scope === 'string' ? resolveScopeTarget(updated.scope, this.config.stores ?? []) : null
          const named = target && target.kind === 'remote' && target.writable ? target.entry : undefined
          return named ? writableRemotes.filter(e => e.url === named.url && e.scope === named.scope) : []
        })()
    // The write gate. No local row to compare with, so the row is judged
    // whole, as a change of text. Only the size rule is deferred: a row whose
    // statement is unchanged on the server is not a text update (below).
    if (walk.length > 0 && hasRestrictedReaders(updated)) throw new Error(`Cannot update ${updated.id} on a team server: ${READERS_STAY_REASON}.`)
    const remoteGate: WriteAdmission | null = walk.length > 0
      ? this.admitWrite({ operation: 'update', caller: 'plur.updateEngram', statement: updated.statement, fields: this._engramContextFields(updated) })
      : null
    if (remoteGate && !remoteGate.ok && remoteGate.code !== 'too_long') throw refusalError(remoteGate)
    if (remoteGate?.ok && remoteGate.statement !== updated.statement) updated = { ...updated, statement: remoteGate.statement! }
    // A row of a local file store is not a server's, whatever its bare id is.
    if (isFileStoreRow(updated, this.config.stores ?? [])) return null
    let asked = false
    for (const entry of walk) {
      // Leak guard: remote-resident, explicit update → THROW on a
      // forbidden hit (no coherent demotion for a remote engram).
      // Scans context fields too, not just the statement.
      this._guardExplicitUpdate(updated.statement, entry.scope, true, this._engramContextFields(updated))
      const serverId = this._stripRemotePrefix(updated.id, entry.scope)
      const driver = this._getRemoteDriver({ url: entry.url!, token: entry.token, scope: entry.scope })
      if (!(await this._mayChangeRemoteRow(entry, driver, updated.id, 'update'))) continue
      if (remoteGate && !remoteGate.ok) {
        // Over the size limit: allowed only when the server already holds
        // exactly this statement, which makes the update a pin or a status
        // change. Anything else, or a server that cannot say, is refused.
        const held = await driver.getById(serverId).catch(() => null)
        if (!held || (held as { statement?: unknown }).statement !== updated.statement) throw refusalError(remoteGate)
      }
      // remote-only: the row the id names on this host must be in a team
      // scope; the host can also hold personal rows.
      if (this._activeBinding() && !(await this._remoteRowOwnedByTeam(driver, serverId))) continue
      // PATCH a focused subset — a full-engram PATCH would require strict
      // schema mirroring on the server. Send the fields most commonly mutated by
      // the callers (setPinned, promote, reportFailure).
      try {
        // Every removal is explicit and traced: a patch
        // that sets `retired` reads the previous status first, so the history
        // records a real transition only. `getById` answers null for both a
        // 404 and an unreachable store, so null or a throw is "unknown" — then
        // the event is still written, flagged, rather than dropped.
        // Agent pinning on a team-store row: the PATCH carries
        // only pinned/status/statement, so a pin request cannot ride along.
        // A restricted caller's NEW pin is refused rather than lost — and so
        // is one whose prior state cannot be read (a 404, an unreachable
        // store or an error): only a row the server says is already pinned
        // may carry `pinned: true` from a restricted caller (fail closed).
        if (updated.pinned === true && this._pinDecisionFor(options?.actor) !== 'allow') {
          const prior = await driver.getById(serverId).catch(() => null)
          if (!prior || (prior as { pinned?: unknown }).pinned !== true) throw this._remotePinRefusal(updated.id, 'update')
        }
        let previous: { status?: string } | null | undefined
        if (updated.status === 'retired' || isOwnerLocked(updated)) {
          try { previous = await driver.getById(serverId) } catch { previous = null }
        }
        if (options?.ownerConfirmed !== true && previous && isOwnerLocked(previous)
          && (updated.status === 'retired' || updated.statement !== (previous as { statement?: string }).statement)) {
          throw lockedForgetError(updated.id, updated.status === 'retired' ? 'retiring it' : 'changing its statement', this.paths.root, entry.scope)
        }
        // The text of a private row is not sent. A pin or a status change is,
        // when the server's own memory has that text already.
        let sendsText = true
        if (staysHere(updated)) {
          const held = await driver.getById(serverId)
          if (!held) continue
          if (held.statement !== updated.statement) throw new PrivateEngramNotSentError(updated.id)
          sendsText = false
        }
        // Asked once, before the first request. A server's row is changed in
        // part, so the change cannot be held there.
        if (pass && !asked && updated.status !== 'retired') await pass.ask('update', updated, { hold: false })
        asked = true
        const patched = await driver.patch(serverId, {
          pinned: updated.pinned,
          status: updated.status,
          ...(sendsText ? { statement: updated.statement } : {}),
        }, updated)
        // `null` is a 404 — this remote does not hold it, so keep looking.
        if (patched) {
          if (updated.status === 'retired' && previous?.status !== 'retired') {
            try {
              this._appendHistory({
                event: 'engram_retired',
                engram_id: updated.id,
                timestamp: this._now().toISOString(),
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
        // A pin refusal is the answer, never "try the next store".
        if (serverId !== updated.id || err instanceof PinDeniedError || err instanceof WriteRefusedError || err instanceof PrivateEngramNotSentError || isLockedMemoryError(err) || err instanceof ExtensionRefusedError) throw err
        continue
      }
    }
    return null
  },

  _reconcileQueuedScope(stored: Engram, toWrite: Engram): void {
    const storedSd = (stored as any).structured_data as Record<string, unknown> | undefined
    const sd: Record<string, unknown> = { ...(((toWrite as any).structured_data as Record<string, unknown> | undefined) ?? {}) }
    let changed = false
    if (storedSd && '_retireRemote' in storedSd) { sd._retireRemote = storedSd._retireRemote; changed = true }
    else if ('_retireRemote' in sd) { delete sd._retireRemote; changed = true }
    // Queue bookkeeping is PLUR's own, like the flag above: a caller's version
    // would be sent as the idempotency key without a scan.
    const pending = storedSd?._outbox as { target_url?: string; target_scope?: string } | undefined
    if (pending) { if (sd._outbox !== pending) { sd._outbox = pending; changed = true } }
    else if ('_outbox' in sd) { delete sd._outbox; changed = true }
    if (storedSd?._queuedElsewhere !== sd._queuedElsewhere) {
      if (storedSd?._queuedElsewhere) sd._queuedElsewhere = storedSd._queuedElsewhere
      else delete sd._queuedElsewhere
      changed = true
    }
    // A queued remote-only save keeps its queue entry through a same-scope
    // update: it is read from the STORED row, so a
    // caller's object without `_outbox` cannot turn it into a local row.
    if (pending && Plur._isRemoteOnlyQueued(stored) && toWrite.status !== 'active') throw this._queuedStaysRemote(stored)
    // No retarget, not even to another team scope.
    if (pending && Plur._isRemoteOnlyQueued(stored) && toWrite.scope !== stored.scope) throw this._queuedStaysRemote(stored)
    if (pending && Plur._isRemoteOnlyQueued(stored) && toWrite.scope === stored.scope) {
      sd._outbox = storedSd!._outbox
      changed = true
    }
    if (pending && stored.status !== 'retired' && toWrite.scope !== stored.scope) {
      changed = true
      const stores = this.config.stores ?? []
      const newScope = toWrite.scope
      // A personal scope goes where the ONE selected store is: a local store
      // sharing the identical scope keeps the row local, so its pending
      // delivery is cancelled rather than retargeted to the url.
      // One resolver: the retarget is the store a fresh write would use, and a
      // scope two servers claim refuses the whole update before anything is
      // saved, as learn does.
      const target = resolveScopeTarget(newScope, stores)
      if (target.kind === 'conflict') throw new ScopeConflictError(newScope, target.servers)
      const writable = target.kind === 'remote' && target.writable ? target.entry : undefined
      // A save queued from a remote-only folder keeps going to a team store:
      // never cancelled into a local row.
      // (A personal url store can be `writable` here: only a team
      // scope is a destination for it.)
      if (Plur._isRemoteOnlyQueued(stored) && (!writable || !this._isDeliverableTeamScope(newScope))) throw this._queuedStaysRemote(stored)
      const personalLocal = target.kind === 'local' && !!target.entry && newScope.toLowerCase().startsWith('user:')
      if (personalLocal) {
        delete sd._outbox
        logger.warning(
          `[plur] update of ${stored.id} moved it to "${newScope}", which a local store holds, and cancelled its `
          + `pending delivery to ${pending.target_url ?? '?'} (scope "${pending.target_scope ?? stored.scope}").`,
        )
      } else if (isLocalOnlyScope(newScope, stores)) {
        delete sd._outbox
        logger.warning(
          `[plur] update of ${stored.id} moved it to "${newScope}" and cancelled its pending delivery to `
          + `${pending.target_url ?? '?'} (scope "${pending.target_scope ?? stored.scope}") — like rescope.`,
        )
      } else if (writable) {
        sd._outbox = { ...pending, target_url: writable.url, target_scope: newScope, attempt_count: 0, last_error: '' }
      } else {
        delete sd._outbox
        logger.warning(
          `[plur] update of ${stored.id} moved it to "${newScope}", which has no writable remote store — its pending `
          + `delivery to ${pending.target_url ?? '?'} (scope "${pending.target_scope ?? stored.scope}") was CANCELLED. `
          + `Rescope it to a store scope to deliver it.`,
        )
      }
    }
    // security audit 2026-11-06: a retarget or content edit is a new logical write, so it gets a new idempotency key
    const moved = toWrite.scope !== stored.scope
    if (pending && stored.status !== 'retired' && sd._outbox
      && (moved || pushedContentSignature(stored) !== pushedContentSignature(toWrite))) {
      sd._outbox = reviseWrite((moved ? sd._outbox : storedSd!._outbox) as QueuedWrite, moved)
      changed = true
    }
    // A team save that waited here for review: approved, it is queued. The mark
    // is read from the stored row, so a caller cannot queue a local memory with it.
    const awaits = storedSd?._awaitsReview as { scope?: string } | undefined
    if (awaits !== undefined || '_awaitsReview' in sd) {
      delete sd._awaitsReview
      changed = true
      const stays = awaits && toWrite.status === 'active' && toWrite.scope === awaits.scope && !staysHere(toWrite)
      if (stays && toWrite.commitment === 'draft') sd._awaitsReview = awaits
      const entry = stays && toWrite.commitment !== 'draft' ? this._remoteWriteEntry(toWrite.scope) : undefined
      if (entry) {
        sd._outbox = { target_url: entry.url!, target_scope: toWrite.scope, queued_at: this._now().toISOString(), last_attempt: '', attempt_count: 0, last_error: '', idempotency_key: randomUUID() }
      }
    }
    // Taken out of the queue or moved: what a server may hold of it goes. The
    // default store sees to that for every writer; a store passed in does not.
    if (pending && (toWrite.status === 'retired' || !sd._outbox || moved) && withdrawSent(sd, storedSd!._outbox as QueuedWrite, this._now().toISOString())) changed = true
    // Marked private or given named readers: what was already sent of it, if anything landed, goes.
    if (pending && sd._outbox && staysHere(toWrite) && withdrawHeld(sd, this._now().toISOString())) changed = true
    if (changed) (toWrite as any).structured_data = Object.keys(sd).length > 0 ? sd : undefined
  },

  async setPinned(id: string, pinned: boolean, options?: { scope?: string; actor?: PinActor; reason?: string }): Promise<Engram | null> {
    this._assertWritable()
    const pinPolicy = pinned === true ? this._pinDecisionFor(options?.actor) : 'allow'
    await this._remoteOnlyRefuseLocalRow(id, 'Pinning', options?.scope)
    // Which store holds it. Ids are minted per store, so a bare id can name
    // a local engram AND an unrelated remote one; pinning local-first without a
    // check could change the wrong engram silently.
    // `scope: "primary"` = the local row only; a url store's scope = that
    // store only; omitted = local first, refused when the id is ambiguous.
    const targetScope = options?.scope
    if (targetScope !== undefined && (typeof targetScope !== 'string' || targetScope.trim() === '')) {
      throw new TypeError('plur.setPinned: scope must be a non-empty string')
    }
    if (targetScope) this.reloadConfigIfChanged()
    // The resolver's entry over the stores a pin can write to: a readonly
    // store never receives the PATCH, so it does not compete, and a scope two
    // WRITABLE servers claim is refused before either is asked.
    const scopedEntry = targetScope && targetScope !== 'primary'
      ? this._pinTargetEntry(targetScope, `nothing was ${pinned ? 'pinned' : 'unpinned'}`)
      : undefined
    if (targetScope && targetScope !== 'primary' && !scopedEntry) {
      throw new Error(`Cannot pin in scope "${targetScope}": no writable url store is registered for it. Use scope "primary" for the local engram.`)
    }
    // A namespaced id pins in the one store it names —
    // never through another writable store that shares its old prefix.
    if (!targetScope) id = await this._resolveNamespacedId(id, pinned ? 'pin' : 'unpin')
    if (!targetScope && this._hasUrlStore()) {
      const pre = (await this._loadTargeted([id])).find(e => e.id === id)
      if (pre) {
        for (const p of await this._probeIdCollisions(id)) {
          if (p.outcome === 'present') {
            throw new Error(
              `Ambiguous engram ID "${id}": exists in both the local store and remote scope "${p.scope}", so it was `
              + `not ${pinned ? 'pinned' : 'unpinned'}. Pass scope: "primary" for the local engram, or the namespaced id `
              + `${namespaceEngramId(this._stripRemotePrefix(id, p.scope), p.scope)} (or scope: "${p.scope}") for the remote one.`,
            )
          }
          if (p.outcome === 'auth_rejected') {
            const evidence = this._idSeenRemotely(id)
            if (evidence) throw this._rejectedTokenRefusal(p, id, evidence, pinned ? 'pin' : 'unpin', `pass scope: "primary"`)
            logger.warning(`[plur] ${this._rejectedTokenWarning(p, id, pinned ? 'pinned' : 'unpinned')}`)
          }
          if (p.outcome === 'unreachable') {
            logger.warning(`[plur] remote scope "${p.scope}" could not be reached to rule out another engram with id ${id} `
              + `(${p.detail ?? 'no answer'}) — ${pinned ? 'pinning' : 'unpinning'} the LOCAL engram unverified.`)
          }
        }
      }
    }
    const pass = await this._writePass({ actor: options?.actor })
    // Local primary first (skipped when a remote scope was named).
    const localResult = scopedEntry ? null : await this._withStoreLock(this.paths.engrams, async () => {
      // Targeted read: resolving one engram by id.
      const engrams = await this._loadTargeted([id])
      const idx = engrams.findIndex(e => e.id === id)
      if (idx === -1) return null
      const e = engrams[idx]
      // Agent pinning: a NEW pin by a restricted caller is
      // refused (deny) or recorded as a request for the owner (request).
      if (pinned === true && e.pinned !== true && pinPolicy !== 'allow') {
        if (pinPolicy === 'deny') throw new PinDeniedError(e.id, 'pin')
        const asked = asPinRequested({ ...e, updated_at: this._now().toISOString() } as Engram,
          buildPinRequest(options?.actor ?? this._defaultActor, 'pin', { reason: options?.reason, requested_at: this._now().toISOString() }))
        if (pass) await pass.ask('pin', asked)
        engrams[idx] = asked
        await this._updateEngrams(engrams, [asked])
        await this._syncIndex()
        pass?.committed('pin', asked)
        return asked
      }
      // Pinning is a mutation, so it moves `updated_at`.
      // A pin (or unpin) settles any pending request for it.
      const updated: Engram = {
        ...(e.pinned !== true ? withoutPinRequest(e as unknown as Record<string, unknown>) as unknown as Engram : e),
        pinned: pinned === true ? true : undefined,
        updated_at: this._now().toISOString(),
      }
      // Pinned two-tier model: an unpin clears the tier and the priority with
      // the flag. They describe a pin; left behind, a later re-pin would
      // silently restore hard-tier membership without the cap ever being
      // consulted.
      if (pinned !== true) {
        delete (updated as { pinned_tier?: unknown }).pinned_tier
        delete (updated as { pinned_priority?: unknown }).pinned_priority
      }
      // A re-pin of an engram that still carries `pinned_tier: 'hard'` (written
      // before unpin cleared it, or by another path) is a hard-tier write.
      await this._assertHardTierFits(updated)
      if (pass) await pass.ask('pin', updated)
      engrams[idx] = updated
      // Incremental write: only the (un)pinned engram row changed.
      await this._updateEngrams(engrams, [updated])
      await this._syncIndex()
      pass?.committed('pin', updated)
      return updated
    })
    if (localResult) return localResult
    if (targetScope === 'primary') return null
    // A team-store row cannot carry a pin request (the PATCH sends `pinned`
    // only), so a restricted caller's pin there is refused, not lost.
    if (pinPolicy !== 'allow') throw this._remotePinRefusal(id, 'pin')

    let remotePatched: {
      patched: Engram; driver: RemoteStore; serverId: string; scope: string
      /** Whether the engram was pinned BEFORE this call; null when unknown. */
      priorPinned: boolean | null
    } | null = null
    // Remote routing. Strip the namespace prefix
    // before sending the server the unprefixed ID it knows about. Same
    // refusal rule as `_updateEngramReturning`: a namespaced id names ONE
    // store, so its refusal is thrown; a bare id keeps walking and reports
    // null rather than a success that did not happen.
    for (const entry of (scopedEntry ? [scopedEntry] : (this.config.stores ?? []))) {
      if (!entry.url || entry.readonly === true) continue
      // remote-only: a personal or non-team url store is out of reach.
      if (this._remoteOnly && !(scopedEntry ? this._isDeliverableTeamScope(entry.scope) : this._remoteOnlyWalkAllows(entry.scope))) continue
      const serverId = scopedEntry ? this._stripForScope(id, entry.scope) : this._stripRemotePrefix(id, entry.scope)
      // A bare id names no store: one this folder sends nothing to on its own is not asked.
      if (!scopedEntry && serverId === id && this._withholdsServer(entry.url)) continue
      const driver = this._getRemoteDriver({ url: entry.url, token: entry.token, scope: entry.scope })
      // The team store's host may also hold personal rows under the same token:
      // act on a bare id only when its row there is in a team scope.
      if (this._remoteOnly && !(await this._remoteRowOwnedByTeam(driver, this._stripRemotePrefix(id, entry.scope)))) continue
      // A bare id must be this store's row: a readonly store's row must not be pinned here.
      if (!scopedEntry && serverId === id) {
        const current = typeof driver.getById === 'function'
          ? await driver.getById(serverId).catch(() => null)
          : null
        if (current && !this._rowInStore(current, entry)) continue
        if (!(await this._mayChangeRemoteRow(entry, driver, id, pinned ? 'pin' : 'unpin', current ?? undefined))) continue
      }
      try {
        // Awaited; the server's engram is returned and a refusal reaches the `catch`.
        // Send the BOOLEAN, including `false`: a PATCH omits `undefined`, so an unpin would
        // change nothing. Record the prior pin state first (cache, else one GET; pins only)
        // so a refused pin reverts correctly and pinning it again goes through.
        let priorPinned: boolean | null = null
        if (pinned === true) {
          const cachedRow = ((driver as unknown as { cache?: { engrams?: Engram[] } | null }).cache?.engrams ?? [])
            .find(e => e.id === serverId)
          const prior = cachedRow ?? (typeof driver.getById === 'function' ? await driver.getById(serverId) : null)
          priorPinned = prior ? (prior as { pinned?: boolean }).pinned === true : null
        }
        if (pass) {
          // Extensions are asked about the memory, so it has to be read first.
          const row = await driver.getById(serverId)
          if (!row) continue
          await pass.ask('pin', { ...row, pinned: pinned || undefined } as Engram)
        }
        const patched = await driver.patch(serverId, { pinned })
        if (!patched) continue
        remotePatched = { patched, driver, serverId, scope: entry.scope, priorPinned }
        break
      } catch (err) {
        if (serverId !== id || scopedEntry || err instanceof ExtensionRefusedError) throw err
        continue
      }
    }
    if (!remotePatched) return null
    // Pinned two-tier model: a remote re-pin can restore a hard tier the
    // engram still carries (a partial PATCH cannot clear it on unpin). Only
    // the server's answer says which tier the engram is in, so the cap is
    // checked on it — under the store lock, like every other hard-tier write
    // — and a pin that would overrun the cap is reverted to the state recorded
    // before the PATCH and refused. There is a window between the PATCH and
    // the revert. An engram that was already pinned is not checked: re-pinning
    // it cannot grow the tier. When the prior state is unknown (no cached row,
    // GET failed) the engram is treated as previously unpinned.
    const { patched, driver, serverId, scope, priorPinned } = remotePatched
    if (pinned === true && priorPinned !== true && isHardPinned(patched as never)) {
      try {
        await this._withStoreLock(this.paths.engrams, async () => {
          await this._assertHardTierFits({ ...patched, id: namespaceEngramId(serverId, scope) })
        })
      } catch (err) {
        // Surface a failed revert: swallowing it would report "refused" while
        // the engram stays pinned over the cap on the server.
        let revertError: string | null = null
        try {
          // Back to the recorded prior state. It is "not pinned" here: an
          // engram that was pinned before the call never reaches this check.
          const reverted = await driver.patch(serverId, { pinned: false })
          if (!reverted) revertError = 'the server no longer holds the engram (404)'
        } catch (e) {
          revertError = (e as Error).message
        }
        if (revertError) {
          throw new Error(
            `${(err as Error).message} The pin was applied on the remote store and could NOT be reverted ` +
            `(${revertError}); the engram ${serverId} is still pinned there. Unpin it explicitly.`,
          )
        }
        throw err
      }
    }
    pass?.committed('pin', patched)
    return patched
  },

  async setPinnedAsync(id: string, pinned: boolean, options?: { scope?: string; actor?: PinActor; reason?: string }): Promise<Engram | null> {
    return await this.setPinned(id, pinned, options)
  },

  async listPinned(): Promise<Engram[]> {
    const all = await this._readCorpus()
    const readable = this._readable()
    return all.filter(e => (e as any).pinned === true && e.status === 'active' && readable(e))
  },

  hardTierCap(): number {
    return pinnedHardCap(
      this.config.injection_budget ?? DEFAULT_INJECTION_BUDGET,
      this.config.injection?.pinned_hard_ratio ?? DEFAULT_PINNED_HARD_RATIO,
      this.config.injection?.pinned_ratio ?? 0.5,
    )
  },

  async _assertHardTierFits(candidate: Engram, pendingTokens = 0): Promise<number> {
    if (!isHardPinned(candidate as never)) return 0
    // A retired (or otherwise non-active) engram is not injected, so it is
    // outside the tier: editing or retiring it must never be refused because
    // the tier is full. listPinned() already excludes such rows from the total.
    if (candidate.status !== undefined && candidate.status !== 'active') return 0
    const cost = estimateTokens(candidate as never)
    const hard = (await this.listPinned()).filter(e => isHardPinned(e as never))
    const previous = hard.find(e => e.id === candidate.id)
    if (previous && cost <= estimateTokens(previous as never)) return cost
    const others = hard.filter(e => e.id !== candidate.id)
    const current = others.reduce((n, e) => n + estimateTokens(e as never), 0) + pendingTokens
    const cap = this.hardTierCap()
    if (current + cost > cap) {
      const list = others.map(e => `${e.id} (${estimateTokens(e as never)} tokens)`).join(', ')
      throw new Error(
        `Hard-tier pinned cap exceeded: the hard tier holds ${current} tokens, ` +
        `this engram costs ${cost}, and the cap is ${cap} ` +
        `(injection.pinned_hard_ratio of the pinned quota). ` +
        `Existing hard-tier engrams: [${list}]. ` +
        `Pin it in the soft tier instead, or unpin a hard-tier engram first.`,
      )
    }
    return cost
  },

  async pinnedQuota(candidateId?: string, options?: { scope?: string }): Promise<{
    quota: number
    used: number
    free: number
    count: number
    over: boolean
    /** Pinned engrams, most-expendable first — the unpin suggestion order. */
    entries: Array<{ id: string; statement: string; cost: number; net_feedback: number; last_accessed: string | null }>
    /** Set when `candidateId` names a not-yet-pinned engram: what pinning it would cost. */
    candidate?: { id: string; cost: number; would_be: number; fits: boolean }
  }> {
    const budget = this.config.injection_budget ?? DEFAULT_INJECTION_BUDGET
    const ratio = this.config.injection?.pinned_ratio ?? 0.5
    const quota = Math.floor(budget * ratio)
    const pinned = await this.listPinned()

    const entries = pinned.map(e => {
      const fb = givenRatings(e.feedback_signals)
      return {
        id: e.id,
        statement: e.statement,
        cost: estimateTokens(e as never),
        net_feedback: fb.positive - fb.negative,
        last_accessed: e.activation?.last_accessed ?? null,
      }
    })

    // Ordered by COST, largest first — "what frees the most budget", which is
    // arithmetic. Deliberately NOT an expendability ranking: most engrams are
    // never rated, so a feedback-based sort collapses into noise and can propose
    // unpinning important rules.
    //
    // `net_feedback` and `last_accessed` are still reported per entry, because
    // they are real signals a human can weigh. They are just not a ranking.
    entries.sort((a, b) => b.cost - a.cost)

    const used = entries.reduce((n, e) => n + e.cost, 0)

    let candidate: { id: string; cost: number; would_be: number; fits: boolean } | undefined
    // setPinned refuses a scope two servers claim, so there is
    // no pin to cost — and no server is asked for the row.
    const quotaScope = options?.scope
    const quotaTarget = quotaScope && quotaScope !== 'primary'
      ? resolveScopeTarget(quotaScope, this._pinCandidateStores())
      : undefined
    // An explicit non-primary scope costs a candidate only where setPinned
    // would pin it: a writable url store the resolver selects.
    const pinnable = !quotaTarget || (quotaTarget.kind === 'remote' && quotaTarget.writable)
    if (candidateId && pinnable) {
      // Cost the engram the pin will actually change. A bare
      // id can name a local engram and an unrelated remote one; with a scope,
      // look where that scope says, as setPinned will.
      const scope = quotaScope
      // The store the pin WRITES to: setPinned takes the
      // resolver's writable entry for the scope, so cost that one's row.
      const entry = quotaTarget?.kind === 'remote' && quotaTarget.writable ? quotaTarget.entry : undefined
      // remote-only: only a deliverable team scope's store is asked.
      const bound = this._activeBinding()
      const e = bound && entry && !this._isDeliverableTeamScope(entry.scope)
        ? null
        : scope === 'primary'
        ? (await this._loadTargeted([candidateId])).find(r => r.id === candidateId) ?? null
        : entry
          ? await this._getRemoteDriver({ url: entry.url!, token: entry.token, scope: entry.scope })
            .getById(this._stripForScope(candidateId, entry.scope))
          : await this.rowForChange(candidateId)
      // Already-pinned is a no-op re-pin, not a new commitment — it must not
      // be charged twice or it would refuse itself.
      if (e && (e as { pinned?: boolean }).pinned !== true) {
        const cost = estimateTokens(e as never)
        candidate = { id: e.id, cost, would_be: used + cost, fits: used + cost <= quota }
      }
    }

    return {
      quota, used, free: Math.max(0, quota - used),
      count: entries.length, over: used > quota, entries,
      ...(candidate ? { candidate } : {}),
    }
  },

  async repairContentHashes(opts: { apply?: boolean } = {}): Promise<{
    scanned: number
    stale: Array<{ id: string; statement: string }>
    missing: Array<{ id: string; statement: string }>
    unhashable: Array<{ id: string; statement: string }>
    repaired: number
  }> {
    const apply = opts.apply === true
    if (apply) this._assertWritable()
    return await this._withStoreLock(this.paths.engrams, async () => {
      const engrams = await this._primaryStore.load()
      const stale: Array<{ id: string; statement: string }> = []
      const missing: Array<{ id: string; statement: string }> = []
      const unhashable: Array<{ id: string; statement: string }> = []
      const changed: Engram[] = []
      for (const e of engrams) {
        if (!e.statement) continue
        const current = (e as { content_hash?: string }).content_hash
        if (!isHashable(e.statement)) {
          unhashable.push({ id: e.id, statement: e.statement })
          continue
        }
        const correct = computeContentHash(e.statement)
        if (!current) missing.push({ id: e.id, statement: e.statement })
        else if (current !== correct) stale.push({ id: e.id, statement: e.statement })
        else continue
        if (apply) {
          ;(e as { content_hash?: string }).content_hash = correct
          changed.push(e)
        }
      }
      if (apply && changed.length > 0) {
        // `engrams` was loaded INSIDE this lock, so the fallback whole-corpus
        // write is of a current snapshot.
        await this._updateEngrams(engrams, changed)
        await this._syncIndex()
      }
      return { scanned: engrams.length, stale, missing, unhashable, repaired: changed.length }
    })
  },
}
