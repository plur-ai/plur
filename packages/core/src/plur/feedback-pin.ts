import { computeContentHash, isHashable } from '../content-hash.js'
import { namespaceEngramId } from '../engrams.js'
import { EXTENSION_DATA_CAP_BYTES, ExtensionRefusedError } from '../extensions/report.js'
import { applyFeedbackSignal, givenRatings, type FeedbackSource } from '../feedback.js'
import { findLatestInjectionFor, injectionMemories, isInjectionId } from '../history.js'
import type { Plur } from '../index.js'
import { DEFAULT_PINNED_HARD_RATIO, estimateTokens, isHardPinned, pinnedHardCap } from '../inject.js'
import { patchInternalMeta } from '../internal-meta.js'
import { logger } from '../logger.js'
import {
  asPinRequested,
  buildPinRequest,
  PinDeniedError,
  withoutPinRequest,
  type PinActor,
} from '../pin-policy.js'
import { DEFAULT_INJECTION_BUDGET, type StoreEntry } from '../schemas/config.js'
import type { Engram } from '../schemas/engram.js'
import { resolveScopeTarget } from '../store-resolver.js'
import { FEEDBACK_SOURCE_CAPABILITY, type RemoteStore } from '../store/remote-store.js'
import { applyRepairedFields, refusalError, WriteRefusedError } from '../write-gate.js'
import { REMOTE_PROBE_TIMEOUT_MS } from './helpers.js'
import type { MutationOutcome, PinnedQuota, RepairHashesResult, SaveMetaEngramsResult } from './types.js'
import {
  admitEngramUpdate,
  pushedContentSignature,
  reconcileQueuedScope,
  updateEngramReturning,
} from './update-engram.js'

export { pushedContentSignature } from './update-engram.js'

export interface FeedbackPinMethods {
  /**
   * Record feedback and adjust retrieval strength across primary, configured stores, and packs.
   * `options.source: 'auto'` adjusts ranking only and never changes `commitment`.
   */
  feedback(id: string, signal: 'positive' | 'negative' | 'neutral', options?: FeedbackOptions): Promise<MutationOutcome>
  /** @deprecated Name the store in the options: `{ store }`. */
  feedback(id: string, signal: 'positive' | 'negative' | 'neutral', scope?: string, options?: FeedbackOptions): Promise<MutationOutcome>

  /** @internal */
  _feedback(id: string, signal: 'positive' | 'negative' | 'neutral', scope: string | undefined, options: FeedbackOptions | undefined, warnings: string[], rated: { injectionId?: string }): Promise<MutationOutcome>

  /** @internal */
  _logInjectionOutcome(engramId: string, signal: 'positive' | 'negative' | 'neutral', source?: FeedbackSource, injectionId?: string): string | undefined

  /** Save extracted meta-engrams through the write gate, skipping existing IDs and demoting sensitive content. */
  saveMetaEngrams(metas: Engram[]): Promise<SaveMetaEngramsResult>

  /** @internal */
  _admitUpdate(updated: Engram, stored: Engram): Engram

  /** Update an existing engram by ID (awaits remote PATCH when remote-routed); returns true if written. */
  updateEngram(updated: Engram, options?: { actor?: PinActor; ownerConfirmed?: boolean }): Promise<boolean>

  /** @deprecated Use {@link updateEngram}; differs only in returning the written engram instead of a boolean. */
  updateEngramAsync(updated: Engram, options?: { actor?: PinActor; ownerConfirmed?: boolean }): Promise<Engram | null>

  /** @internal */
  _updateEngramReturning(updated: Engram, options?: { actor?: PinActor; ownerConfirmed?: boolean }): Promise<Engram | null>

  /** @internal */
  _reconcileQueuedScope(stored: Engram, toWrite: Engram): void

  /** Toggle the always-load (`pinned`) flag for an engram (awaits remote PATCH when remote-routed). */
  setPinned(id: string, pinned: boolean, options?: { scope?: string; actor?: PinActor; reason?: string }): Promise<Engram | null>

  /** @deprecated Use {@link setPinned}. */
  setPinnedAsync(id: string, pinned: boolean, options?: { scope?: string; actor?: PinActor; reason?: string }): Promise<Engram | null>

  /** List engrams that have `pinned: true`. */
  listPinned(): Promise<Engram[]>

  /** Token cap of the hard pinned tier (`injection.pinned_hard_ratio` of {@link pinnedQuota}); never exceeds the pinned quota. */
  hardTierCap(): number

  /** @internal */
  _assertHardTierFits(candidate: Engram, pendingTokens?: number): Promise<number>

  /** Pinned-budget accounting and unpin suggestion order, with optional projected fit for `candidateId`. */
  pinnedQuota(candidateId?: string, options?: { scope?: string }): Promise<PinnedQuota>

  /** Inspect or recompute (`apply: true`) stale/missing `content_hash` values in the primary store. */
  repairContentHashes(opts?: { apply?: boolean }): Promise<RepairHashesResult>
}

/** A payload as the hooks get it: a JSON copy within the size limit. */
function outcomePayload(value: unknown): unknown {
  const json = JSON.stringify(value)
  if (json === undefined || Buffer.byteLength(json) > EXTENSION_DATA_CAP_BYTES) {
    throw new TypeError(`plur.feedback: payload must be JSON of at most ${EXTENSION_DATA_CAP_BYTES} bytes`)
  }
  return JSON.parse(json)
}

/** Which store holds the memory: "primary", or the scope of a configured store. */
export interface StoreOption {
  store?: string
  /** @deprecated Removed in 0.26. Use `store`. */
  scope?: string
}

/**
 * The store a call names, under either name.
 * @deprecated Removed in 0.26. Pass `{ store }` directly.
 */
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

function appendFeedbackHistorySafe(
  plur: Plur,
  id: string,
  data: Record<string, unknown>,
  remote: boolean,
): void {
  try {
    plur._appendHistory({ event: 'feedback_received', engram_id: id, timestamp: plur._now().toISOString(), data })
  } catch (err) {
    const loc = remote ? ' remotely' : ''
    logger.warning(
      `[plur] feedback on ${id} was applied${loc} but its history record could not be written: `
      + `${(err as Error).message}. Do not retry — the signal is already counted.`,
    )
  }
}

async function feedbackExplicitRemote(
  plur: Plur,
  entry: StoreEntry,
  id: string,
  signal: 'positive' | 'negative' | 'neutral',
  scope: string,
  auto: boolean,
  sourceData: Record<string, unknown>,
): Promise<void> {
  if (entry.readonly === true) throw new Error('Engram is in a readonly store')
  const handle = plur._openRemoteTarget(entry, id, { explicitScope: true })
  if (auto && !(await handle.driver.hasCapability(FEEDBACK_SOURCE_CAPABILITY))) {
    const where = entry.scope ?? entry.url!
    throw new Error(
      `Automatic feedback is not sent to this remote store: ${id} is in "${where}", whose server does not `
      + `advertise the "${FEEDBACK_SOURCE_CAPABILITY}" capability. Rate it with plur_feedback to send an explicit signal.`,
    )
  }
  const remoteEngram = await handle.getRow()
  if (!remoteEngram) throw new Error(`Engram "${id}" not found in store "${scope}"`)
  const access = await handle.checkRowAccess('rate', { eagerRow: true })
  if (access !== 'ok') throw new Error(`Engram "${id}" not found in store "${scope}"`)
  await handle.driver.feedback(handle.serverId, signal, auto ? { source: 'auto' as const } : undefined)
  appendFeedbackHistorySafe(plur, id, { signal, routed_to: 'remote', scope, ...sourceData }, true)
}

async function feedbackRemoteWalk(
  plur: Plur,
  id: string,
  signal: 'positive' | 'negative' | 'neutral',
  scope: string | undefined,
  auto: boolean,
  sourceData: Record<string, unknown>,
  unverifiedStores: string[],
): Promise<boolean> {
  const remoteOpts = auto ? { source: 'auto' as const } : undefined
  for (const handle of plur._remoteWalkCandidates(id, { targetScope: scope, includeReadonly: true })) {
    const { entry, driver, serverId } = handle
    if (auto && !(await driver.hasCapability(FEEDBACK_SOURCE_CAPABILITY))) continue
    if (entry.readonly === true) {
      const roFound = await handle.getRow()
      if (roFound && plur._rowInStore(roFound, entry)) throw new Error('Engram is in a readonly store')
      continue
    }
    if (plur._remoteOnly && !(await handle.isTeamOwned())) continue
    let owns: boolean
    try {
      owns = await driver.existsById(serverId, { signal: AbortSignal.timeout(REMOTE_PROBE_TIMEOUT_MS) })
    } catch (err) {
      unverifiedStores.push(entry.scope ?? entry.url!)
      logger.warning(
        `[plur] could not reach "${entry.scope ?? entry.url}" while looking for ${id} `
        + `(${(err as Error).message}) — it may hold this engram.`,
      )
      continue
    }
    if (!owns) continue
    const foundRemote = await handle.getRow()
    if (!foundRemote) continue
    const access = await handle.checkRowAccess('rate', { eagerRow: true })
    if (access !== 'ok') continue
    await driver.feedback(serverId, signal, remoteOpts)
    appendFeedbackHistorySafe(plur, id, { signal, routed_to: 'remote', ...sourceData }, true)
    return true
  }
  return false
}

export const feedbackPinMethods: FeedbackPinMethods & ThisType<Plur> = {
  // An extension sees a rating and cannot refuse one.
  async feedback(id: string, signal: 'positive' | 'negative' | 'neutral', scopeOrOptions?: string | FeedbackOptions, more?: FeedbackOptions): Promise<MutationOutcome> {
    this._assertWritable()
    const options = typeof scopeOrOptions === 'object' && scopeOrOptions !== null ? scopeOrOptions : more
    const scope = scopeOrOptions === undefined || scopeOrOptions === options ? namedStore(options, 'plur.feedback') : scopeOrOptions as string
    const warnings: string[] = []
    const rated: { injectionId?: string } = {}
    const payload = options?.payload === undefined ? undefined : outcomePayload(options.payload)
    const named = options?.injectionId
    if (named !== undefined) {
      if (typeof named !== 'string' || !isInjectionId(named)) {
        throw new TypeError(`plur.feedback: not an injection id: ${JSON.stringify(named)}. Pass the injection_id a recall or an injection returned.`)
      }
      const given = injectionMemories(this.paths.root, named, this._now())
      if (given && !given.includes(id)) warnings.push(`${id} was not among the memories of ${named}, so the rating counts but is not linked to it.`)
      else rated.injectionId = named
    }
    const outcome = await this._feedback(id, signal, scope, options, warnings, rated)
    try {
      const pass = await this._writePass({ hints: options?.hints })
      if (pass) {
        const row = await this.rowForChange(id)
        if (row) pass.committed('feedback', row)
        if (rated.injectionId) {
          pass.outcome({ injectionId: rated.injectionId, engramId: id, signal, source: options?.source ?? 'explicit', ...(payload !== undefined ? { payload } : {}) })
        }
      }
    } catch (err) {
      logger.warning(`[plur] extensions were not told about the rating of ${id}: ${(err as Error).message}`)
    }
    return outcome
  },

  // Rating with scope primary never rates a remote memory; an explicit scope only ever rates its claiming store.
  async _feedback(id: string, signal: 'positive' | 'negative' | 'neutral', scope: string | undefined, options: FeedbackOptions | undefined, warnings: string[], rated: { injectionId?: string }): Promise<MutationOutcome> {
    await this._remoteOnlyRefuseLocalRow(id, 'Rating', scope)
    const asGiven = id
    const linked = (): void => {
      rated.injectionId = this._logInjectionOutcome(asGiven, signal, options?.source, options?.injectionId === undefined ? undefined : rated.injectionId ?? '')
    }
    const auto = options?.source === 'auto'
    const applyOpts = auto ? { source: 'auto' as const } : {}
    const sourceData = auto ? { source: 'auto' as const } : {}
    scope = this._validateExplicitScope(scope, 'plur.feedback')

    // An explicit scope claimed by two servers is refused before either server is asked.
    const entry = this._resolveScopedRemoteTarget(scope, {
      outcome: 'nothing was rated',
      action: 'rate in',
      localAction: 'rate the LOCAL engram',
    })
    if (entry) {
      await feedbackExplicitRemote(this, entry, id, signal, scope!, auto, sourceData)
      linked()
      return { warnings }
    }

    if (!scope) id = await this._resolveNamespacedId(id, 'rate')
    // An automatic rating never waits on the network, and moves strength one step but never commitment.
    const probedOutsideLock = await this._probePrimaryCollisionBeforeLock(id, {
      targetScope: scope,
      skipLive: auto,
      decide: probes => this._decideFeedbackProbes(id, probes, warnings),
    })
    // Rating by a bare id with no scope is refused when the same id also exists in a remote store.
    const found = await this._mutatePrimaryRow(id, async ({ engram }) => {
      if (!scope && !probedOutsideLock) {
        this._decideFeedbackProbes(id, await this._probeIdCollisions(id, { skipLive: auto }), warnings)
      }
      applyFeedbackSignal(engram, signal, this._now().toISOString().slice(0, 10), applyOpts)
      return {
        write: true,
        result: true,
        afterWrite: () => appendFeedbackHistorySafe(this, id, { signal, ...sourceData }, false),
      }
    })
    if (found) { linked(); return { warnings } }
    if (scope === 'primary') throw new Error(`Engram "${id}" not found in primary store`)

    const handledSecondary = await this._mutateSecondaryRow(id, {
      readonlyError: 'Engram is in a readonly store',
      mutate: ({ engram }) => {
        applyFeedbackSignal(engram, signal, this._now().toISOString().slice(0, 10), applyOpts)
        return 'mutated'
      },
      afterWrite: () => linked(),
    })
    if (handledSecondary) return { warnings }

    this._assertScopeAllowsRemoteWalk(id, scope)
    /** Stores this walk could not reach — so "not found" can say so. */
    const unverifiedStores: string[] = []
    if (await feedbackRemoteWalk(this, id, signal, scope, auto, sourceData, unverifiedStores)) {
      linked()
      return { warnings }
    }
    await this._feedbackPack(id, signal, unverifiedStores, applyOpts)
    linked()
    return { warnings }
  },

  _logInjectionOutcome(engramId: string, signal: 'positive' | 'negative' | 'neutral', source?: FeedbackSource, injection?: string): string | undefined {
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

  async saveMetaEngrams(metas: Engram[]): Promise<SaveMetaEngramsResult> {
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
      let pendingHard = 0
      for (const meta of metas) {
        if (existingIds.has(meta.id)) { skipped++; continue }
        // Each meta memory goes through the write gate whole before saving; a credential refuses the batch.
        const scope = meta.scope ?? 'global'
        const contextFields = this._engramContextFields(meta)
        const admission = this.admitWrite({
          operation: 'meta', caller: 'plur.saveMetaEngrams',
          statement: meta.statement, fields: contextFields, visibility: meta.visibility, scope, inferred: true,
        })
        if (!admission.ok) {
          if (admission.code === 'injection') {
            logger.warning(`[plur] meta-engram ${meta.id} skipped: prompt injection pattern (${admission.pattern}) in a model-inferred statement.`)
            injectionRefused.push(meta.id)
            skipped++
            continue
          }
          throw admission.code === 'credential'
            ? new WriteRefusedError({ ...admission, reason: `Secret detected in meta-engram ${meta.id}: ${admission.pattern}. Use config.allow_secrets to override.` })
            : refusalError(admission)
        }
        meta.statement = admission.statement!
        applyRepairedFields(meta as unknown as Record<string, unknown>, contextFields, admission.fields)
        if (meta.claim_class === undefined) meta.claim_class = 'inferred'
        pendingHard += await this._assertHardTierFits(meta, pendingHard)
        const hits = admission.offending
        if (hits.length > 0) {
          const patterns = [...new Set(hits.map(h => h.pattern))].join(', ')
          logger.warning(
            `[plur] sensitive content (${patterns}) held back from shared scope "${scope}" `
            + `in meta-engram ${meta.id} — demoted to local/private so it is not written to a `
            + `shared store. Re-scope deliberately if this is a false positive.`,
          )
          meta.scope = 'local'
          meta.visibility = 'private'
          patchInternalMeta(meta, { _demoted: { from: scope, to: 'local', patterns } })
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
    return admitEngramUpdate(this, updated, stored)
  },

  async updateEngram(updated: Engram, options?: { actor?: PinActor; ownerConfirmed?: boolean }): Promise<boolean> {
    return (await this._updateEngramReturning(updated, options)) !== null
  },

  async updateEngramAsync(updated: Engram, options?: { actor?: PinActor; ownerConfirmed?: boolean }): Promise<Engram | null> {
    return await this._updateEngramReturning(updated, options)
  },

  async _updateEngramReturning(updated: Engram, options?: { actor?: PinActor; ownerConfirmed?: boolean }): Promise<Engram | null> {
    return updateEngramReturning(this, updated, options)
  },

  _reconcileQueuedScope(stored: Engram, toWrite: Engram): void {
    reconcileQueuedScope(this, stored, toWrite)
  },

  // A namespaced id is pinned only in its store; a readonly store row is never pinned via bare id, and re-pinning is never refused.
  async setPinned(id: string, pinned: boolean, options?: { scope?: string; actor?: PinActor; reason?: string }): Promise<Engram | null> {
    this._assertWritable()
    const pinPolicy = pinned === true ? this._pinDecisionFor(options?.actor) : 'allow'
    await this._remoteOnlyRefuseLocalRow(id, 'Pinning', options?.scope)
    const targetScope = this._validateExplicitScope(options?.scope, 'plur.setPinned')
    // A pin under an explicit scope never sends a PATCH to a readonly store; a dual-claimed scope is refused first.
    const scopedEntry = this._resolveScopedRemoteTarget(targetScope, {
      outcome: `nothing was ${pinned ? 'pinned' : 'unpinned'}`,
      action: 'pin in',
      localAction: 'pin the LOCAL engram',
      pinOnly: true,
    })
    if (!targetScope) id = await this._resolveNamespacedId(id, pinned ? 'pin' : 'unpin')
    await this._probePrimaryCollisionBeforeLock(id, {
      targetScope,
      decide: probes => this._decidePinProbes(id, pinned, probes),
    })
    const pass = await this._writePass({ actor: options?.actor })
    // Already pinned is not a new pin and is never restricted.
    const localResult = scopedEntry ? null : await this._mutatePrimaryRow(id, async ({ engram: e }) => {
      if (pinned === true && e.pinned !== true && pinPolicy !== 'allow') {
        if (pinPolicy === 'deny') throw new PinDeniedError(e.id, 'pin')
        const asked = asPinRequested({ ...e, updated_at: this._now().toISOString() } as Engram,
          buildPinRequest(options?.actor ?? this._defaultActor, 'pin', { reason: options?.reason, requested_at: this._now().toISOString() }))
        if (pass) await pass.ask('pin', asked)
        return { write: true, replacement: asked, result: asked, afterWrite: () => { pass?.committed('pin', asked) } }
      }
      const updated: Engram = {
        ...(e.pinned !== true ? withoutPinRequest(e as unknown as Record<string, unknown>) as unknown as Engram : e),
        pinned: pinned === true ? true : undefined,
        updated_at: this._now().toISOString(),
      }
      if (pinned !== true) { delete updated.pinned_tier; delete updated.pinned_priority }
      await this._assertHardTierFits(updated)
      if (pass) await pass.ask('pin', updated)
      return { write: true, replacement: updated, result: updated, afterWrite: () => { pass?.committed('pin', updated) } }
    })
    if (localResult) return localResult
    if (targetScope === 'primary') return null
    if (pinPolicy !== 'allow') throw this._remotePinRefusal(id, 'pin')

    let remotePatched: { patched: Engram; driver: RemoteStore; serverId: string; scope: string; priorPinned: boolean | null } | null = null
    for (const handle of this._remoteWalkCandidates(id, { targetScope, explicitEntry: scopedEntry, includeReadonly: false })) {
      const { entry, driver, serverId, isNamespaced } = handle
      if (this._remoteOnly && !(await handle.isTeamOwned())) continue
      if ((await handle.checkRowAccess(pinned ? 'pin' : 'unpin', { eagerRow: true })) !== 'ok') continue
      try {
        let priorPinned: boolean | null = null
        if (pinned === true) {
          const cachedRow = ((driver as unknown as { cache?: { engrams?: Engram[] } | null }).cache?.engrams ?? []).find(e => e.id === serverId)
          const prior = (await handle.getRow()) ?? cachedRow ?? null
          priorPinned = prior ? prior.pinned === true : null
        }
        if (pass) {
          const row = await handle.getRow()
          if (!row) continue
          await pass.ask('pin', { ...row, pinned: pinned || undefined } as Engram)
        }
        const patched = await driver.patch(serverId, { pinned })
        if (!patched) continue
        remotePatched = { patched, driver, serverId, scope: entry.scope, priorPinned }
        break
      } catch (err) {
        if (isNamespaced || scopedEntry || err instanceof ExtensionRefusedError) throw err
        continue
      }
    }
    if (!remotePatched) return null
    const { patched, driver, serverId, scope, priorPinned } = remotePatched
    if (pinned === true && priorPinned !== true && isHardPinned(patched as never)) {
      try {
        await this._withStoreLock(this.paths.engrams, async () => {
          await this._assertHardTierFits({ ...patched, id: namespaceEngramId(serverId, scope) })
        })
      } catch (err) {
        let revertError: string | null = null
        try {
          // Revert always restores unpinned because already-pinned rows never reach this branch.
          const reverted = await driver.patch(serverId, { pinned: false })
          if (!reverted) revertError = 'the server no longer holds the engram (404)'
        } catch (e) { revertError = (e as Error).message }
        if (revertError) {
          throw new Error(
            `${(err as Error).message} The pin was applied on the remote store and could NOT be reverted `
            + `(${revertError}); the engram ${serverId} is still pinned there. Unpin it explicitly.`,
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
    return all.filter(e => e.pinned === true && e.status === 'active' && readable(e))
  },

  hardTierCap(): number {
    return pinnedHardCap(
      this.config.injection_budget ?? DEFAULT_INJECTION_BUDGET,
      this.config.injection?.pinned_hard_ratio ?? DEFAULT_PINNED_HARD_RATIO,
      this.config.injection?.pinned_ratio ?? 0.5,
    )
  },

  // Editing or retiring a non-active memory is never refused because the hard pinned tier is full.
  async _assertHardTierFits(candidate: Engram, pendingTokens = 0): Promise<number> {
    if (!isHardPinned(candidate as never)) return 0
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
        `Hard-tier pinned cap exceeded: the hard tier holds ${current} tokens, `
        + `this engram costs ${cost}, and the cap is ${cap} `
        + `(injection.pinned_hard_ratio of the pinned quota). `
        + `Existing hard-tier engrams: [${list}]. `
        + `Pin it in the soft tier instead, or unpin a hard-tier engram first.`,
      )
    }
    return cost
  },

  // Pricing a pin does not charge an already-pinned engram, so a re-pin is never refused by its own cost.
  async pinnedQuota(candidateId?: string, options?: { scope?: string }): Promise<PinnedQuota> {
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
    entries.sort((a, b) => b.cost - a.cost)
    const used = entries.reduce((n, e) => n + e.cost, 0)

    let candidate: { id: string; cost: number; would_be: number; fits: boolean } | undefined
    // Pin quota refuses to price a candidate in a scope two servers claim, asking neither server.
    const quotaScope = options?.scope
    const quotaTarget = quotaScope && quotaScope !== 'primary'
      ? resolveScopeTarget(quotaScope, this._pinCandidateStores())
      : undefined
    const pinnable = !quotaTarget || (quotaTarget.kind === 'remote' && quotaTarget.writable)
    if (candidateId && pinnable) {
      const scope = quotaScope
      const entry = quotaTarget?.kind === 'remote' && quotaTarget.writable ? quotaTarget.entry : undefined
      const bound = this._activeBinding()
      const e = bound && entry && !this._isDeliverableTeamScope(entry.scope)
        ? null
        : scope === 'primary'
          ? (await this._loadTargeted([candidateId])).find(r => r.id === candidateId) ?? null
          : entry
            ? await this._getRemoteDriver({ url: entry.url!, token: entry.token, scope: entry.scope })
              .getById(this._stripForScope(candidateId, entry.scope))
            : await this.rowForChange(candidateId)
      if (e && e.pinned !== true) {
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

  async repairContentHashes(opts: { apply?: boolean } = {}): Promise<RepairHashesResult> {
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
        const current = e.content_hash
        if (!isHashable(e.statement)) { unhashable.push({ id: e.id, statement: e.statement }); continue }
        const correct = computeContentHash(e.statement)
        if (!current) missing.push({ id: e.id, statement: e.statement })
        else if (current !== correct) stale.push({ id: e.id, statement: e.statement })
        else continue
        if (apply) { e.content_hash = correct; changed.push(e) }
      }
      if (apply && changed.length > 0) {
        await this._updateEngrams(engrams, changed)
        await this._syncIndex()
      }
      return { scanned: engrams.length, stale, missing, unhashable, repaired: changed.length }
    })
  },
}
