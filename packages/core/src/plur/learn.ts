import { randomUUID } from 'crypto'
import { learnContextContent } from '../content-fields.js'
import { engramIdDatePrefix, generateEngramId, namespaceEngramId } from '../engrams.js'
import { resolveValidity, type ResolvedValidity } from '../expiry.js'
import { ExtensionRefusedError } from '../extensions/report.js'
import { closestByWords } from '../fts.js'
import type { GitScopeOutcome } from '../git-origin.js'
import type { Plur } from '../index.js'
import { isHardPinned } from '../inject.js'
import { isPackRow, patchInternalMeta, storeScopeOf } from '../internal-meta.js'
import { assessLearnCompleteness } from '../learn-completeness.js'
import type { LearnAsyncDeps } from '../learn-async.js'
import { isOwnerLocked, lockedMemoryError, type OwnerConfirmedOption } from '../locked.js'
import { logger } from '../logger.js'
import { staysHere } from '../may-leave.js'
import { launchImmediateOutboxPush, type RowsSeen } from '../outbox-push.js'
import { freezeBody, markSend, recordAttempt, type QueuedWrite, type WireEdges } from '../outbox-write.js'
import { READERS_STAY_REASON, readersKey } from '../readers.js'
import { classifyRemoteFailure } from '../remote-failure.js'
import { tokenHealthKey } from '../remote-recall.js'
import type { Engram } from '../schemas/engram.js'
import type { ScopeSource } from '../scope-routing.js'
import { resolveScopeTarget } from '../store-resolver.js'
import { DRAFT_CAPABILITY, DraftNotAcceptedError, RemoteAbortedError, type RemoteStore } from '../store/remote-store.js'
import type { TensionPair } from '../tensions.js'
import type {
  LearnAsyncContext,
  LearnAsyncResult,
  LearnBatchResult,
  LearnContext,
  LlmFunction,
  RecallOptions,
} from '../types.js'
import { DEFAULT_REMOTE_WRITE_TIMEOUT_MS } from './helpers.js'
import {
  buildEngramShape,
  deliveryDetailsOf,
  deliveryOfEngram,
  outboxReasonOf,
  stampLearnMarkers,
} from './learn-delivery.js'
import { OWN_READ } from './serve-pass.js'
import { loadProjectedAndSecondary } from './pack-projection.js'
import type {
  DeliveryDetails,
  DeliveryInfo,
  LearnRoutedOptions,
  NearDuplicatesResult,
  OutboxReasonCode,
  SecondarySupersede,
} from './types.js'
import { extensionWriter, heldBy, heldDraft, type WritePass } from './write-pass.js'

export interface PreparedLearnWrite {
  statement: string
  context: LearnContext | undefined
  scope: string
  guarded: Awaited<ReturnType<Plur['_guardSensitiveScope']>>
  validity: ResolvedValidity
}

/** Adjust a `supersedes_unless_locked` context when any target was locked or un-supersedeable. */
function applySupersedeAdjustments(
  context: LearnContext,
  wantedCount: number,
  keep: string[],
  linkOnly: string[],
  lockedSeen: boolean,
): LearnContext {
  if (keep.length === wantedCount) return context
  return {
    ...context,
    supersedes: keep,
    ...(linkOnly.length ? { related: [...new Set([...(context.related ?? []), ...linkOnly])] } : {}),
    ...(lockedSeen ? { commitment: 'draft' as const } : {}),
  }
}

async function resolveSupersedesUnlessLocked(
  plur: Plur,
  context: LearnContext,
  canDelegate: boolean,
  engrams: Engram[],
  allEngrams: Engram[],
): Promise<{ context: LearnContext; secondarySupersedes: SecondarySupersede[] }> {
  // A supersede proposed by the duplicate checker never lands on a locked memory; the replacement is saved as draft atomically.
  const secondarySupersedes: SecondarySupersede[] = []
  const wanted = context.supersedes ?? []
  if (!context.supersedes_unless_locked || wanted.length === 0) return { context, secondarySupersedes }

  const primaryRows = canDelegate ? await plur._primaryStore.loadByIds!(wanted) : engrams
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
    const seen = allEngrams.find(e => e.id === t)
    const seenStoreScope = storeScopeOf(seen)
    const info = seen && !isPackRow(seen) && typeof seenStoreScope === 'string'
      ? await plur._findEngramStore(t, seenStoreScope)
      : null
    if (info && info.path !== plur.paths.engrams) {
      const row = (await plur._storeAt(info.path).load()).find(e => e.id === info.originalId)
      if (row?.commitment === 'locked') { lockedSeen = true; continue }
      if (row && row.status === 'active' && !info.readonly && !plur._readonly) {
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
  return { context: applySupersedeAdjustments(context, wanted.length, keep, linkOnly, lockedSeen), secondarySupersedes }
}

async function persistLearnAndFinish(
  plur: Plur,
  engrams: Engram[],
  engram: Engram,
  secondarySupersedes: SecondarySupersede[],
  supersededTargets: Engram[],
  now: string,
  unpersistableHit: Engram | null,
  scope: string,
  pass: WritePass | null,
  historyExtra: Record<string, unknown>,
  afterPersist?: () => void,
): Promise<Engram> {
  // Any superseded-by edge written in a secondary store is always undone if the new memory cannot be written.
  const undoSecondary = await plur._landSecondarySupersedes(engram, secondarySupersedes)
  try { await plur._appendEngram(engrams, engram) } catch (err) { await undoSecondary(); throw err }
  if (plur._primaryStore.append) await plur._updateEngrams(engrams, supersededTargets)
  await plur._syncIndex()
  for (const m of plur._dropQuotes(engram.relations?.supersedes ?? [])) logger.warning(`[plur] learn: ${m}`)
  afterPersist?.()
  plur._appendHistory({
    event: 'engram_created',
    engram_id: engram.id,
    timestamp: now,
    data: { type: engram.type, scope: engram.scope, source: engram.source, ...historyExtra },
  })
  if (unpersistableHit) await plur._noteUnpersistableRecurrence(unpersistableHit, scope, engram.id)
  pass?.committed('learn', engram)
  return engram
}

async function executeLockedLearn(
  plur: Plur,
  statement: string,
  context: LearnContext | undefined,
  options: OwnerConfirmedOption | undefined,
  guarded: PreparedLearnWrite['guarded'],
  validity: ResolvedValidity,
  pass: WritePass | null,
): Promise<Engram> {
  const scope = guarded.scope
  const ps = plur._primaryStore
  // In a remote-only folder, a save never uses the store's own hash lookup over personal rows.
  const canDelegate = plur._learnCanDelegate() && !plur._remoteOnly
  const engrams = canDelegate ? [] : await ps.load()
  const allEngrams = plur._remoteOnly
    ? await plur._writeDedupCorpus(scope)
    : canDelegate
      ? await loadProjectedAndSecondary(plur)
      : await plur._loadAllEngrams()

  if (context?.supersedes?.length && !context.supersedes_unless_locked) {
    const own = canDelegate ? await ps.loadByIds!(context.supersedes) : engrams
    plur._refuseLockedSupersede(context.supersedes, [...own, ...allEngrams], options)
  }

  const readers = plur._readersKeyOf(context)
  const { primaryHashMatch, hashMatch, foreign: sameScopeForeign } =
    await plur._learnHashMatch(statement, scope, canDelegate, allEngrams, readers)
  if (hashMatch && !plur._incomingCarriesNewContent(hashMatch, context)) {
    // Only ever rows the writer can persist reach this hash-match branch.
    const corpusInHand = primaryHashMatch ? [primaryHashMatch] : engrams
    return await plur._recordDuplicate(hashMatch, corpusInHand, scope, context, statement)
  }

  const inferred = context?.claim_class === 'inferred'
  const writer = extensionWriter(plur)
  const match = readers ? { hit: null, foreign: null } : await plur._crossScopeMatch(statement, allEngrams, scope, { inferred, heldBack: plur._heldBack(context) })
  const cross = writer ? { hit: null, foreign: null } : match
  const crossHasNew = cross.hit !== null && plur._incomingCarriesNewContent(cross.hit, context)
  if (cross.hit && !crossHasNew && inferred) return cross.hit
  if (cross.hit && !crossHasNew && !plur._isTeamValidation(scope, cross.hit)) {
    return await plur._recordCrossScopeRecurrence(cross.hit, engrams, scope, context)
  }
  if (cross.hit && !inferred) await plur._recordCrossScopeRecurrence(cross.hit, engrams, scope, context)
  const unpersistableHit = sameScopeForeign ?? cross.foreign

  let secondarySupersedes: SecondarySupersede[] = []
  if (context) {
    ({ context, secondarySupersedes } = await resolveSupersedesUnlessLocked(plur, context, canDelegate, engrams, allEngrams))
  }

  const id = canDelegate
    ? await ps.nextEngramId!(engramIdDatePrefix(plur._now()))
    : generateEngramId([...engrams, ...allEngrams], await plur._idsInUse(), plur._now())
  plur._rememberMintedId(id)
  const now = plur._now().toISOString()
  let engram: Engram = {
    ...plur._buildEngramShape(statement, scope, context, now, validity, eid => plur._ancestorsOf(engrams, eid), guarded.scopeSource),
    id,
  }
  await plur._assertHardTierFits(engram)
  stampLearnMarkers(engram, guarded, true)
  if (writer) engram = heldDraft(engram, writer)
  if (pass) engram = await pass.ask('learn', engram)
  const held = heldBy(engram)

  // Reverse superseded-by edges are always written on every primary superseded target, including targeted loads.
  const supersededTargets = context?.supersedes?.length
    ? plur._writeSupersededByEdges(canDelegate ? await ps.loadByIds!(context.supersedes) : engrams, context.supersedes, id)
    : []

  const remoteDriver = plur._resolveRemoteStoreForScope(scope)
  const stays = remoteDriver ? staysHere(engram, remoteDriver.knownCapability(DRAFT_CAPABILITY)) : null
  if (stays && stays.why !== 'draft') {
    logger.warning(`[plur:learn] ${readers ? `engram not sent to the team server: ${READERS_STAY_REASON}` : 'private engram not routed to remote'} (scope=${scope}), writing locally`)
  } else if (remoteDriver && stays) {
    if (plur._remoteOnly) throw held ? plur._heldNeedsLocalStore(held) : new DraftNotAcceptedError(engram.id, remoteDriver.endpointUrl)
    patchInternalMeta(engram, { _awaitsReview: { scope } })
  } else if (remoteDriver) {
    return commitOutboxLearn(plur, engram, remoteDriver, scope, now, canDelegate, context, engrams, secondarySupersedes, supersededTargets, unpersistableHit, pass)
  }

  return persistLearnAndFinish(plur, engrams, engram, secondarySupersedes, supersededTargets, now, unpersistableHit, scope, pass, {})
}

async function commitOutboxLearn(
  plur: Plur,
  engram: Engram,
  remoteDriver: RemoteStore,
  scope: string,
  now: string,
  canDelegate: boolean,
  context: LearnContext | undefined,
  engrams: Engram[],
  secondarySupersedes: SecondarySupersede[],
  supersededTargets: Engram[],
  unpersistableHit: Engram | null,
  pass: WritePass | null,
): Promise<Engram> {
  // Queued target is always the server the router dialled for its scope, never merely the first listed; fallback lookup never throws.
  const storeEntry = plur._remoteWriteEntry(scope)
  const attemptedTokenFp = storeEntry?.token ? tokenHealthKey(storeEntry.token) : undefined
  // Each queued write's idempotency key is random, minted once and persisted — never derived from an id.
  let pushKey: string
  let write: QueuedWrite | undefined
  if (!storeEntry) {
    pushKey = randomUUID()
    logger.warning(`[plur:learn] remote driver resolved for scope=${scope} but no writable entry — skipping outbox`)
  } else {
    const edgeRows = canDelegate && context?.supersedes?.length ? await plur._primaryStore.loadByIds!(context.supersedes) : engrams
    const q = plur._prepareQueuedWrite(engram, storeEntry.url!, scope, now, edgeRows, true)
    write = q.write
    pushKey = q.pushKey
    patchInternalMeta(engram, { _outbox: write })
  }
  return persistLearnAndFinish(
    plur, engrams, engram, secondarySupersedes, supersededTargets, now, unpersistableHit, scope, pass,
    { routed_to: 'remote', outbox: true },
    () => {
      const rowsSeen: RowsSeen = { stamp: plur._engramsFileStamp(), keys: new Map([[engram.id, pushKey]]), leaving: new Map() }
      if (!write?.waits_for) {
        launchImmediateOutboxPush(plur, {
          engram, remoteDriver, storeEntry, scope, pushKey, write, now,
          body: write?.body, attemptedTokenFp, rowsSeen,
        })
      }
    },
  )
}

export interface LearnMethods {
  /** @internal */
  _prepareLearnWrite(fn: 'learn' | 'learnRouted', statement: string, context?: LearnContext): Promise<PreparedLearnWrite>

  /** @internal */
  _prepareQueuedWrite(engram: Engram, targetUrl: string, scope: string, now: string, rows: readonly Engram[], includeRemoteOnlyMeta?: boolean): { write: QueuedWrite; edges: WireEdges; pushKey: string }

  /** @internal */
  _refuseLockedSupersede(ids: readonly string[], rows: Engram[], options?: OwnerConfirmedOption): void

  /** Save a learning to the local primary store (or queue for remote outbox when targeting a remote scope). */
  learn(statement: string, context?: LearnContext, options?: OwnerConfirmedOption): Promise<Engram>

  /**
   * Report the closest existing engrams to `statement` (reporting only: never suppresses a write and never throws).
   * Pass `excludeId` for the just-written engram so it does not match itself.
   */
  nearDuplicates(statement: string, context?: LearnContext, excludeId?: string): Promise<NearDuplicatesResult>

  /** Save a learning with remote routing: POSTs directly to a matching writable remote store, falling back to outbox on failure. */
  learnRouted(statement: string, context?: LearnContext, options?: LearnRoutedOptions): Promise<Engram>

  /** @internal */
  _learnRouted(statement: string, context?: LearnContext, options?: LearnRoutedOptions): Promise<Engram>

  /** @internal */
  _commitRemoteRouted(localPlaceholder: Engram, remoteDriver: RemoteStore, scope: string, now: string, allEngrams: Engram[], unpersistableHit: Engram | null, lockHeld: boolean, remoteTimeoutMs?: number, attemptedTokenFp?: string): Promise<Engram>

  /**
   * Report where a `learn`/`learnRouted` result landed (pure, no network).
   * A shared-scope save that lands locally instead of a team server is reported with a warning, never silently.
   */
  deliveryOf(engram: Engram, requestedScope?: string, folder?: GitScopeOutcome | null): DeliveryInfo

  /** @internal */
  _deliveryDetails(engram: Engram, requestedScope?: string): DeliveryDetails

  /** @internal */
  _outboxReason(engram: Engram): { reason: string; reason_code: OutboxReasonCode }

  /** Return the read-path ID (`ENG-{storePrefix(scope)}-…` for remote-backed scopes, unchanged otherwise). */
  readIdFor(engram: { id: string; scope: string; readers?: unknown; visibility?: unknown }): string

  /** @internal */
  _buildEngramShape(statement: string, scope: string, context: LearnContext | undefined, now: string, validity?: ResolvedValidity, ancestorsOf?: (id: string) => string[], scopeSource?: ScopeSource): Engram

  /** @internal */
  _spareLocked(context: LearnContext, driver: RemoteStore, scope: string): Promise<LearnContext>

  /** @internal */
  _takesDrafts(driver: RemoteStore | null, timeoutMs?: number): Promise<boolean>

  /** @internal */
  _heldNeedsLocalStore(extension: string): ExtensionRefusedError

  /** @internal */
  _learnAsyncDeps(): Promise<LearnAsyncDeps>

  /** @internal */
  _learnAsyncDepsAll(): Promise<LearnAsyncDeps>

  /** Async learn with LLM-driven deduplication. */
  learnAsync(statement: string, context?: LearnAsyncContext): Promise<LearnAsyncResult>

  /** Batch learn with LLM dedup (LLM calls capped, default 50). */
  learnBatch(statements: Array<{ statement: string; context?: LearnAsyncContext }>, llm?: LlmFunction, opts?: { maxLlmCalls?: number }): Promise<LearnBatchResult>
}

export const learnMethods: LearnMethods & ThisType<Plur> = {
  async _prepareLearnWrite(fn: 'learn' | 'learnRouted', statement: string, context?: LearnContext): Promise<PreparedLearnWrite> {
    this._assertWritable()
    context = this._withRuntimeAttribution(context)
    ;({ statement, context } = this._validateLearnInput(fn, statement, context))
    const guarded = await this._guardSensitiveScope(statement, context)
    const scope = guarded.scope
    this._refuseScopeConflict(scope)
    context = guarded.context
    const validity = resolveValidity(statement, context)
    return { statement, context, scope, guarded, validity }
  },

  _prepareQueuedWrite(engram: Engram, targetUrl: string, scope: string, now: string, rows: readonly Engram[], includeRemoteOnlyMeta = false): { write: QueuedWrite; edges: WireEdges; pushKey: string } {
    const pushKey = randomUUID()
    const write: QueuedWrite = {
      target_url: targetUrl,
      target_scope: scope,
      queued_at: now,
      last_attempt: now,
      attempt_count: 0,
      last_error: '',
      idempotency_key: pushKey,
      ...(includeRemoteOnlyMeta && this._remoteOnly ? { remote_only: true, remote_only_folder: this._remoteOnly.folder } : {}),
    }
    const edges = this._wireSupersedes(engram, targetUrl, rows, { keepUnknown: true })
    if (edges.kept.length > 0) write.server_edges = edges.kept
    if (edges.waits_for) write.waits_for = edges.waits_for
    else { freezeBody(write, engram, targetUrl, edges); markSend(write) }
    return { write, edges, pushKey }
  },

  _refuseLockedSupersede(ids: readonly string[], rows: Engram[], options?: OwnerConfirmedOption): void {
    if (options?.ownerConfirmed === true) return
    for (const id of ids) {
      if (!rows.some(e => e.id === id && isOwnerLocked(e))) continue
      throw lockedMemoryError(id, 'replacing it with a new memory', ['learn', { placeholder: '<statement>' }, '--supersedes', id],
        this.paths.root, 'plur learn <statement> --supersedes <id>')
    }
  },

  // Background push is claimed so concurrent flush never posts twice; remote-only queued saves are never turned into local rows.
  async learn(statement: string, context?: LearnContext, options?: OwnerConfirmedOption): Promise<Engram> {
    const prepared = await this._prepareLearnWrite('learn', statement, context)
    ;({ statement, context } = prepared)
    const { guarded, validity } = prepared
    const pass = await this._writePass(context)
    if (context?.commitment === 'draft' && context.visibility !== 'private') {
      await this._takesDrafts(this._resolveRemoteStoreForScope(guarded.scope))
    }
    return await this._withStoreLock(
      this.paths.engrams,
      () => executeLockedLearn(this, statement, context, options, guarded, validity, pass),
      { retryIfLost: true },
    )
  },

  async _spareLocked(context: LearnContext, driver: RemoteStore, scope: string): Promise<LearnContext> {
    const local = this._remoteOnly ? [] : await this._loadTargeted(context.supersedes!)
    const keep: string[] = []
    const link: string[] = []
    let locked = false
    for (const t of context.supersedes!) {
      const mine = local.find(e => e.id === t)
      const [there] = this._wireSupersedes({ relations: { supersedes: [t] } } as Engram, driver.endpointUrl, local, { keepUnknown: true }).ids
      const theirs = there === undefined ? undefined : await driver.getById(this._stripRemotePrefix(there, scope)).catch(() => null)
      if (mine?.commitment === 'locked' || theirs?.commitment === 'locked') locked = true
      else (theirs === null ? link : keep).push(t)
    }
    return applySupersedeAdjustments(context, context.supersedes!.length, keep, link, locked)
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

  async nearDuplicates(statement: string, context?: LearnContext, excludeId?: string): Promise<NearDuplicatesResult> {
    const dedupCfg = this.config.dedup ?? {}
    if (dedupCfg.enabled === false || dedupCfg.mode === 'off') return { mode: 'hash-only' }
    if (this._activeBinding()) return { mode: 'hash-only' }
    let candidates: Engram[] = []
    try {
      try {
        candidates = await this.withoutWithheld(await this.recall(statement, { limit: 6, include_replaced: true, [OWN_READ]: true } as RecallOptions))
      } catch { candidates = [] }
      candidates = candidates.filter(c => c.status === 'active' && c.id !== excludeId)
      if (context?.scope) candidates = candidates.filter(c => c.scope === context.scope)
      if (candidates.length === 0) return { mode: 'hash-only' }

      const { embeddingSearchWithScores } = await import('../embeddings.js')
      const {
        NEAR_DUPLICATE_OBSERVATION_FLOOR,
        buildNearDuplicateQuery,
        rankNearDuplicates,
        buildNearDuplicateHistoryEvent,
      } = await import('../learn-async.js')
      const query = buildNearDuplicateQuery(statement, context)
      const scored = await embeddingSearchWithScores(candidates, query, candidates.length, this.paths.root, { disabled: this._embeddingsDisabled })
      if (scored.length === 0) return { mode: 'lexical', near_duplicates: closestByWords(statement, candidates) }

      const { top, topEntries } = rankNearDuplicates(scored.map(s => ({ id: s.engram.id, score: s.score })), candidates, 3)
      if (top && top.score >= NEAR_DUPLICATE_OBSERVATION_FLOOR) {
        try {
          this._appendHistory(buildNearDuplicateHistoryEvent(top, statement, context, this._now().toISOString(), { path: 'learn' }))
        } catch { /* observation only */ }
      }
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
      return { mode: 'cosine', near_duplicates: topEntries }
    } catch (err) {
      logger.warning(`near-duplicate reporting without a model: ${err}`)
      return candidates.length > 0 ? { mode: 'lexical', near_duplicates: closestByWords(statement, candidates) } : { mode: 'hash-only' }
    }
  },

  async learnRouted(statement: string, context?: LearnContext, options?: LearnRoutedOptions): Promise<Engram> {
    const git = this._activeGitScope()
    const engram = await this._learnRouted(statement, context, options)
    this._savedIn.set(engram, git)
    return engram
  },

  async _learnRouted(statement: string, context?: LearnContext, options?: LearnRoutedOptions): Promise<Engram> {
    // Save deadline bounds only the server request; local work is never raced, and timeout always falls back to outbox.
    const remoteTimeoutMs = options?.remoteTimeoutMs ?? DEFAULT_REMOTE_WRITE_TIMEOUT_MS
    if (!(Number.isFinite(remoteTimeoutMs) && remoteTimeoutMs > 0)) {
      throw new TypeError('plur.learnRouted: remoteTimeoutMs must be a positive number of milliseconds')
    }
    const prepared = await this._prepareLearnWrite('learnRouted', statement, context)
    ;({ statement, context } = prepared)
    const { scope, guarded } = prepared
    const remoteDriver = this._resolveRemoteStoreForScope(scope)
    const attemptedToken = this._remoteWriteEntry(scope)?.token
    const attemptedTokenFp = attemptedToken ? tokenHealthKey(attemptedToken) : undefined
    if (!remoteDriver || staysHere(context)) {
      const engram = await this.learn(statement, context, { ownerConfirmed: options?.ownerConfirmed })
      stampLearnMarkers(engram, guarded, true)
      return engram
    }
    const allEngrams = await this._writeDedupCorpus(scope)
    if (context?.supersedes?.length && !context.supersedes_unless_locked) {
      this._refuseLockedSupersede(context.supersedes, [...(this._remoteOnly ? [] : await this._loadTargeted(context.supersedes)), ...allEngrams], options)
    }
    if (context?.supersedes_unless_locked && context.supersedes?.length) context = await this._spareLocked(context, remoteDriver, scope)
    const { hit: hashMatch, foreign: unpersistableHit } = await this._firstPersistableHit(
      allEngrams, this._hashDedupPredicate(statement, scope), scope,
    )
    if (hashMatch && !this._incomingCarriesNewContent(hashMatch, context)) {
      return await this._withStoreLock(this.paths.engrams, async () => {
        const engrams = await this._primaryStore.load()
        return await this._recordDuplicate(hashMatch, engrams, scope, context, statement)
      })
    }
    const inferred = context?.claim_class === 'inferred'
    const { hit: crossMatch } = await this._crossScopeMatch(statement, allEngrams, scope, { creditOnly: true, inferred, heldBack: this._heldBack(context) })
    if (crossMatch && !inferred) {
      await this._withStoreLock(this.paths.engrams, async () => {
        const engrams = await this._primaryStore.load()
        await this._recordCrossScopeRecurrence(crossMatch, engrams, scope, context)
      })
    }
    const now = this._now().toISOString()
    const pass = await this._writePass(context)
    let localPlaceholder = this._buildEngramShape(statement, scope, context, now, undefined, undefined, guarded.scopeSource)
    stampLearnMarkers(localPlaceholder, guarded, false)
    if (pass) localPlaceholder = await pass.ask('learn', localPlaceholder)
    const held = heldBy(localPlaceholder)
    if (staysHere(localPlaceholder, localPlaceholder.commitment !== 'draft' || await this._takesDrafts(remoteDriver, remoteTimeoutMs))) {
      if (this._remoteOnly) throw held ? this._heldNeedsLocalStore(held) : new DraftNotAcceptedError('this save', remoteDriver.endpointUrl)
      patchInternalMeta(localPlaceholder, { _awaitsReview: { scope } })
      return await this._withStoreLock(this.paths.engrams, async () => {
        const engrams = await this._primaryStore.load()
        const engram = { ...localPlaceholder, id: generateEngramId([...engrams, ...allEngrams], await this._idsInUse(), this._now()) }
        this._rememberMintedId(engram.id)
        await this._assertHardTierFits(engram)
        await this._appendEngram(engrams, engram)
        await this._syncIndex()
        this._appendHistory({
          event: 'engram_created', engram_id: engram.id, timestamp: now,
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

  // A history write failure after the server stored a memory is never treated as a failed remote write.
  async _commitRemoteRouted(localPlaceholder: Engram, remoteDriver: RemoteStore, scope: string, now: string, allEngrams: Engram[], unpersistableHit: Engram | null, lockHeld: boolean, remoteTimeoutMs?: number, attemptedTokenFp?: string): Promise<Engram> {
    let serverEngram: Engram
    const queued = this._prepareQueuedWrite(localPlaceholder, remoteDriver.endpointUrl, scope, now, allEngrams)
    const { write, edges } = queued
    // Every direct team write always gets its own random idempotency key.
    const writeKey = queued.pushKey
    try {
      if (write.waits_for) throw new Error(`waits for ${write.waits_for}, which has not reached the server yet`)
      // AbortSignal.timeout never keeps the process alive.
      const signal = remoteTimeoutMs !== undefined ? AbortSignal.timeout(remoteTimeoutMs) : undefined
      try {
        const { id: serverId, review_required } = await remoteDriver.appendAndGetServerId(localPlaceholder, { idempotencyKey: writeKey, body: write.body, signal })
        serverEngram = { ...localPlaceholder, id: serverId }
        if (review_required) this._heldForReview.add(serverEngram)
        if (edges.dropped.length > 0) logger.warning(`[plur:learnRouted] ${serverId}: it supersedes ${edges.dropped.join(', ')}, which live only on this machine; the server's copy leaves those edges out`)
        this._noteSeenOnServer([{ id: serverId, scope }])
        this._noteRemoteWriteSucceeded(remoteDriver.endpointUrl)
      } catch (inner) {
        if (inner instanceof RemoteAbortedError && remoteTimeoutMs !== undefined) {
          inner.message = `the server did not answer within ${remoteTimeoutMs}ms (unreachable or not responding)`
        }
        throw inner
      }
    } catch (err) {
      const storeEntry = this._remoteWriteEntry(scope)
      const saveFallback = async () => {
        const engrams = await this._primaryStore.load()
        localPlaceholder.id = generateEngramId([...engrams, ...allEngrams], await this._idsInUse(), this._now())
        this._rememberMintedId(localPlaceholder.id)
        if (storeEntry) {
          if (!write.waits_for) recordAttempt(write, classifyRemoteFailure(err), now, attemptedTokenFp, storeEntry.url)
          patchInternalMeta(localPlaceholder, {
            _outbox: {
              ...write,
              target_url: storeEntry.url!,
              last_error: write.waits_for ? '' : (err as Error).message,
              ...(this._remoteOnly ? { remote_only: true, remote_only_folder: this._remoteOnly.folder } : {}),
            },
          })
        } else {
          logger.warning(`[plur:learnRouted] no writable store for scope=${scope} — saving locally without outbox marker`)
        }
        await this._appendEngram(engrams, localPlaceholder)
        await this._syncIndex()
        this._appendHistory({
          event: 'engram_created', engram_id: localPlaceholder.id, timestamp: now,
          data: { type: localPlaceholder.type, scope, source: localPlaceholder.source, routed_to: 'outbox', error: (err as Error).message },
        })
        if (unpersistableHit) await this._noteUnpersistableRecurrence(unpersistableHit, scope, localPlaceholder.id)
        logger.warning(`[plur:outbox] remote write failed for ${localPlaceholder.id}, queued for retry: ${(err as Error).message}`)
        return localPlaceholder
      }
      return lockHeld ? await saveFallback() : await this._withStoreLock(this.paths.engrams, saveFallback, { retryIfLost: true })
    }

    try {
      this._appendHistory({
        event: 'engram_created', engram_id: serverEngram.id, timestamp: now,
        data: { type: serverEngram.type, scope: serverEngram.scope, source: serverEngram.source, routed_to: 'remote' },
      })
      this._countHeldSent(serverEngram)
      if (unpersistableHit) await this._noteUnpersistableRecurrence(unpersistableHit, scope, serverEngram.id)
    } catch (err) {
      logger.warning(
        `[plur] engram ${serverEngram.id} was stored remotely but its history record could not be `
        + `written: ${(err as Error).message}. The engram is safe; the local audit trail is incomplete.`,
      )
    }
    this._remoteDelivered.add(serverEngram)
    this._heldBy.set(serverEngram, remoteDriver.endpointUrl)
    return serverEngram
  },

  deliveryOf(engram: Engram, requestedScope?: string, folder?: GitScopeOutcome | null): DeliveryInfo {
    return deliveryOfEngram(this, engram, requestedScope, folder)
  },

  _deliveryDetails(engram: Engram, requestedScope?: string): DeliveryDetails {
    return deliveryDetailsOf(this, engram, requestedScope)
  },

  _outboxReason(engram: Engram): { reason: string; reason_code: OutboxReasonCode } {
    return outboxReasonOf(this, engram)
  },

  readIdFor(engram: { id: string; scope: string; readers?: unknown; visibility?: unknown }): string {
    if (staysHere(engram)) return engram.id
    if (resolveScopeTarget(engram.scope, this.config.stores ?? []).kind !== 'remote') return engram.id
    return namespaceEngramId(engram.id, engram.scope)
  },

  _buildEngramShape(statement: string, scope: string, context: LearnContext | undefined, now: string, validity: ResolvedValidity = resolveValidity(statement, context), ancestorsOf: (id: string) => string[] = () => [], scopeSource: ScopeSource = context?.scope != null ? 'explicit' : 'default'): Engram {
    return buildEngramShape(this, statement, scope, context, now, validity, ancestorsOf, scopeSource)
  },

  async _learnAsyncDeps(): Promise<LearnAsyncDeps> {
    const remoteOnly = !!this._remoteOnly
    const deps = await this._learnAsyncDepsAll()
    if (!remoteOnly) return deps
    return { ...deps, isLlmAvailable: () => false, similarityScores: undefined, reinforce: undefined, queueParaphrases: undefined }
  },

  async _learnAsyncDepsAll(): Promise<LearnAsyncDeps> {
    return {
      now: () => this._now(),
      sameReaders: (row: Engram, context?: LearnContext) => readersKey(row) === this._readersKeyOf(context),
      hashDedup: async (statement: string, scope?: string, context?: LearnContext) => (await this._firstPersistableHit(
        await this._writeDedupCorpus(scope ?? ''), this._hashDedupPredicate(statement, scope, this._readersKeyOf(context)), scope,
      )).hit,
      hasNewContent: (hit: Engram, context?: LearnContext) => this._incomingCarriesNewContent(hit, context),
      recallHybrid: async (query: string, options?: { limit?: number }) =>
        this._persistableCandidates(await this.withoutWithheld(await this.recallHybrid(query, { ...options, remote: false, include_replaced: true, [OWN_READ]: true } as RecallOptions))),
      recall: async (query: string, options?: { limit?: number }) =>
        this._persistableCandidates(await this.withoutWithheld(await this.recall(query, { ...options, remote: false, include_replaced: true, [OWN_READ]: true } as RecallOptions))),
      learn: (statement: string, context?: LearnContext) => this.learn(statement, context),
      learnRouted: (statement: string, context?: LearnContext) => this.learnRouted(statement, context),
      getById: (id: string) => this.getById(id),
      store: this._primaryStore,
      engramsPath: this.paths.engrams,
      rootPath: this.paths.root,
      dedupConfig: this.config.dedup ?? {},
      similarityScores: async (statement: string, candidates: Engram[]) => {
        if (candidates.length === 0) return []
        const { embeddingSearchWithScores } = await import('../embeddings.js')
        const scored = await embeddingSearchWithScores(candidates, statement, candidates.length, this.paths.root, { disabled: this._embeddingsDisabled })
        return scored.map(s => ({ id: s.engram.id, score: s.score }))
      },
      isLlmAvailable: () => this._isLlmDedupAvailable(),
      recordLlmSuccess: () => this._recordLlmSuccess(),
      recordLlmFailure: () => this._recordLlmFailure(),
      syncIndex: () => this._syncIndex(),
      offendingHitsForScope: (statement: string, scope: string) => this._offendingHitsForScope(statement, scope),
      admit: (statement: string, context?: LearnAsyncContext) => {
        this._validateLearnMetadata(context)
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
      openReview: async (pair: TensionPair) => (await this.recordTensions([pair])).records[0]?.id,
      holdAsDraft: async (id: string) => {
        const e = await this.rowForChange(id)
        if (e && e.commitment !== 'draft') await this.updateEngram({ ...e, commitment: 'draft' })
      },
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

  // In a remote-only folder, AI dedup only ever compares against and merges into the folder's team scope.
  async learnAsync(statement: string, context?: LearnAsyncContext): Promise<LearnAsyncResult> {
    this._assertWritable()
    context = this._scopeLockedContext(context)
    if (this._remoteOnly) context = this._remoteOnlyContext(context)
    const { learnAsync: learnAsyncImpl } = await import('../learn-async.js')
    const result = await learnAsyncImpl(await this._learnAsyncDeps(), statement, this._canonicalLearnContext(context))
    return { ...result, completeness: assessLearnCompleteness(result.engram) }
  },

  // In a remote-only folder, every batch item is checked before any write so a refused item never half-applies the batch.
  async learnBatch(statements: Array<{ statement: string; context?: LearnAsyncContext }>, llm?: LlmFunction, opts?: { maxLlmCalls?: number }): Promise<LearnBatchResult> {
    this._assertWritable()
    if (this._scopeLock) statements = statements.map(s => ({ ...s, context: this._scopeLockedContext(s.context) }))
    if (this._remoteOnly) statements = statements.map(s => ({ ...s, context: this._remoteOnlyContext(s.context) }))
    const { learnBatch: learnBatchImpl } = await import('../learn-async.js')
    const out = await learnBatchImpl(
      await this._learnAsyncDeps(),
      statements.map(s => ({ ...s, context: this._canonicalLearnContext(s.context) })),
      llm,
      opts,
    )
    return { ...out, results: out.results.map(r => ({ ...r, completeness: assessLearnCompleteness(r.engram) })) }
  },
}
