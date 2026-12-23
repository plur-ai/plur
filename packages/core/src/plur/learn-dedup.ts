import { computeContentHash, findSameContent, sameContent } from '../content-hash.js'
import { engramIdDatePrefix, generateEngramId } from '../engrams.js'
import { RESERVED_STRUCTURED_DATA_KEYS, validateLearnStructuredData } from '../enrich.js'
import { knownExtensionNames } from '../extensions/slots.js'
import { deepJsonEqual, validateContraindications, validateEpistemic, validateReconsiderWhen, validateVerticals } from '../verticals.js'
import { ExtensionRefusedError } from '../extensions/report.js'
import { applyFeedbackSignal } from '../feedback.js'
import type { Plur } from '../index.js'
import {
  asHydrated,
  internalMetaOf,
  isPackRow,
  originalIdOf,
  storeScopeOf,
} from '../internal-meta.js'
import { AUTO_LOCK_REASON_PREFIX, isOwnerLocked } from '../locked.js'
import { logger } from '../logger.js'
import { isRemoteOnlyQueued } from '../remote-only-rows.js'
import type { Engram } from '../schemas/engram.js'
import { isScopeWithin, isSharedScope } from '../scope-util.js'
import type { LearnContext } from '../types.js'
import { LLM_BREAKER_COOLDOWN_MS, LLM_BREAKER_THRESHOLD, LLM_BREAKER_WINDOW_MS } from './helpers.js'
import type { WritePass } from './write-pass.js'

export interface LearnDedupMethods {
  /** @internal */
  _recordDuplicate(hit: Engram, engrams: Engram[], scope: string, context: LearnContext | undefined, statement?: string): Promise<Engram>

  /** @internal False for writable remote scopes: a team save is never absorbed into another scope's memory. */
  _crossScopeRecurrenceApplies(scope: string): boolean

  /** @internal */
  _isTeamValidation(scope: string, _hit: Engram): boolean

  /** @internal */
  _maxRecurrenceCommitment(): 'locked' | 'decided'

  /** @internal Step up commitment ladder, never past `recurrence.max_commitment` or into `locked` while `lockBlocked`. */
  _stepCommitment(c: Engram['commitment'] | undefined, lockBlocked: boolean): Engram['commitment']

  /** @internal */
  _isTeamStoreBound(e: Engram): boolean

  /** @internal */
  _isTeamsMemory(e: Engram): boolean

  /** @internal */
  _promoteTeamCopy(hit: Engram, engrams: Engram[], scope: string, context: LearnContext | undefined, twin: Engram | null): Promise<Engram>

  /** @internal */
  _findGlobalTwin(hit: Engram, engrams: Engram[]): Promise<Engram | null>

  /** @internal */
  _recordCrossScopeRecurrence(hit: Engram, engrams: Engram[], scope: string, context: LearnContext | undefined): Promise<Engram>

  /** @internal */
  _mayPromote(pass: WritePass, operation: 'learn' | 'promote', row: Engram): Promise<boolean>

  /** @internal */
  _isLlmDedupAvailable(): boolean

  /** @internal */
  _recordLlmFailure(): void

  /** @internal */
  _recordLlmSuccess(): void

  /** @internal */
  _incomingCarriesNewContent(hit: Engram, context: LearnContext | undefined): boolean

  /** @internal */
  _reinforceEligible(e: Engram, scope: string): boolean
}

type SourceEntry = Engram['sources'][number]
type PersistenceTarget = 'primary' | 'secondary' | 'in-memory'

/** A draft waits for a person, and an unknown commitment is not ours: both are counted, not moved or copied (#1460). */
const onLadder = (e: Engram): boolean =>
  e.commitment === undefined || ['exploring', 'leaning', 'decided', 'locked'].includes(e.commitment)

function tryValidate<T>(fn: () => T): T | undefined {
  try { return fn() } catch { return undefined }
}

function hasIncomingMetadataChange(hit: Engram, context: LearnContext | undefined): boolean {
  const incoming = tryValidate(() => validateLearnStructuredData(context?.structured_data))
  const sd = (hit.structured_data ?? {}) as Record<string, unknown>
  if (incoming && Object.entries(incoming).some(([k, v]) => v !== undefined && !deepJsonEqual(v, sd[k]))) return true
  const checks: Array<[unknown, unknown]> = [
    [tryValidate(() => validateContraindications(context?.contraindications)), hit.contraindications],
    [tryValidate(() => validateVerticals(context?.verticals)), hit.verticals],
    [tryValidate(() => validateEpistemic(context?.epistemic)), hit.epistemic],
    [tryValidate(() => validateReconsiderWhen(context?.reconsider_when)), hit.reconsider_when],
    [context?.measured_under, hit.measured_under],
  ]
  return checks.some(([val, existing]) => val !== undefined && !deepJsonEqual(val, existing))
}

// The recurrence ladder never widens a memory bound for a team store to global.
function applyRecurrenceMutation(
  plur: Plur,
  e: Engram,
  source: SourceEntry,
  lockedAt: string,
  lockBlockedByTension: boolean,
  promote = true,
): number {
  const newRecurrence = (e.recurrence_count ?? 0) + 1
  e.recurrence_count = newRecurrence
  e.write_count = (e.write_count ?? 1) + 1
  e.sources = [...(e.sources ?? []), source]

  if (newRecurrence >= 2 && promote && onLadder(e)) {
    if (!isOwnerLocked(e) && isSharedScope(e.scope) && !plur._isTeamStoreBound(e)) e.scope = 'global'
    if (e.commitment !== 'locked') {
      e.commitment = plur._stepCommitment(e.commitment, lockBlockedByTension)
      if (lockBlockedByTension && e.commitment === 'decided') {
        logger.info(`[plur:tensions] lock escalation blocked for ${e.id} — unresolved tension`)
      }
      if (e.commitment === 'locked' && !e.locked_at) {
        e.locked_at = lockedAt
        e.locked_reason = `${AUTO_LOCK_REASON_PREFIX}${newRecurrence}x)`
      }
    }
  }
  return newRecurrence
}

// Always copies the fields the mutation sets back onto the returned hit.
function syncHitFromMutated(hit: Engram, mutated: Engram): void {
  hit.scope = mutated.scope
  hit.commitment = mutated.commitment
  hit.recurrence_count = mutated.recurrence_count
  hit.write_count = mutated.write_count
  hit.sources = mutated.sources
  hit.structured_data = mutated.structured_data
  if (mutated.locked_at !== undefined) hit.locked_at = mutated.locked_at
  if (mutated.locked_reason !== undefined) hit.locked_reason = mutated.locked_reason
}

async function persistRecurrenceInSecondary(
  plur: Plur,
  hit: Engram,
  sourceEntry: SourceEntry,
  lockTimestamp: string,
  lockBlockedByTension: boolean,
  promotable: (e: Engram) => Promise<boolean>,
): Promise<{ persistedTo: PersistenceTarget; newRecurrence: number }> {
  // Secondary store reference count is always persisted in the store that holds the hit.
  const storeInfo = await plur._findEngramStore(hit.id, storeScopeOf(hit))
  if (!storeInfo || storeInfo.readonly) {
    return {
      newRecurrence: applyRecurrenceMutation(plur, hit, sourceEntry, lockTimestamp, lockBlockedByTension),
      persistedTo: 'in-memory',
    }
  }
  let persistedTo: PersistenceTarget = 'in-memory'
  let newRecurrence = 0
  await plur._withStoreLock(storeInfo.path, async () => {
    const storeEngrams = await plur._storeAt(storeInfo.path).load()
    const sidx = storeEngrams.findIndex(e => e.id === storeInfo.originalId)
    if (sidx !== -1 && storeEngrams[sidx].status === 'active') {
      const canPromote = await promotable(storeEngrams[sidx])
      newRecurrence = applyRecurrenceMutation(plur, storeEngrams[sidx], sourceEntry, lockTimestamp, lockBlockedByTension, canPromote)
      await plur._writeEngrams(storeInfo.path, storeEngrams)
      await plur._syncIndex()
      persistedTo = 'secondary'
      if (storeEngrams[sidx] !== hit) syncHitFromMutated(hit, storeEngrams[sidx])
    } else {
      const reason = sidx === -1
        ? 'not found in store file'
        : `is ${storeEngrams[sidx].status} in store file (expected active)`
      logger.error(
        `[plur:recurrence] engram ${hit.id} (originalId=${storeInfo.originalId}) `
        + `${reason} at ${storeInfo.path} — mutation stayed in-memory only`,
      )
      newRecurrence = applyRecurrenceMutation(plur, hit, sourceEntry, lockTimestamp, lockBlockedByTension)
      persistedTo = 'in-memory'
    }
  })
  return { persistedTo, newRecurrence }
}

export const learnDedupMethods: LearnDedupMethods & ThisType<Plur> = {
  async _recordDuplicate(hit: Engram, engrams: Engram[], scope: string, context: LearnContext | undefined, statement = ''): Promise<Engram> {
    const idx = engrams.findIndex(e => e.id === hit.id)
    const target = idx !== -1 ? engrams[idx] : hit

    const currentCount = target.write_count ?? 1
    const currentSources = target.sources ?? []
    target.write_count = currentCount + 1
    target.sources = [...currentSources, this._buildSourceEntry(scope, context)]
    if (context?.visibility === 'private') target.visibility = 'private'
    // Exact reinforcement adjusts strength and recency, never commitment.
    const reinforce = this._reinforceExactEnabled(context) && this._reinforceEligible(target, scope)
    let reinforced = false
    const today = this._now().toISOString().slice(0, 10)
    if (reinforce && idx !== -1) {
      applyFeedbackSignal(target, 'positive', today, { source: 'restatement' })
      reinforced = true
    }
    try {
      this._appendHistory({
        event: 'engram_duplicate_absorbed',
        engram_id: target.id,
        timestamp: this._now().toISOString(),
        data: {
          matched_on: 'content_hash',
          write_count_after: target.write_count,
          scope,
          ...(reinforce ? { reinforce: true } : {}),
          content_hash: computeContentHash(statement),
        },
      })
    } catch { /* history is an audit trail, never a gate on the write */ }

    if (idx !== -1) {
      await this._updateEngrams(engrams, [target])
      await this._syncIndex()
    } else {
      const storeInfo = await this._findEngramStore(hit.id, storeScopeOf(hit))
      if (storeInfo && storeInfo.path !== this.paths.engrams && !storeInfo.readonly) {
        const sourceEntry = target.sources.at(-1)!
        await this._withStoreLock(storeInfo.path, async () => {
          const storeEngrams = await this._storeAt(storeInfo.path).load()
          const row = storeEngrams.find(e => e.id === storeInfo.originalId)
          if (!row || row.status !== 'active') return
          row.write_count = (row.write_count ?? asHydrated(row).reference_count ?? 1) + 1
          row.sources = [...(row.sources ?? []), sourceEntry]
          if (context?.visibility === 'private') row.visibility = 'private'
          if (reinforce && this._reinforceEligible(row, scope)) {
            applyFeedbackSignal(row, 'positive', today, { source: 'restatement' })
            reinforced = true
          }
          await this._writeEngrams(storeInfo.path, storeEngrams)
          await this._syncIndex()
          target.write_count = row.write_count
          target.sources = row.sources
          if (reinforced) {
            target.feedback_signals = row.feedback_signals
            target.activation = row.activation
          }
        })
      }
    }
    if (reinforced) {
      this._reinforced.set(target, { decision: 'REINFORCE', existing_id: target.id, existing_statement: target.statement, swallowed: statement })
    }
    return target
  },

  _crossScopeRecurrenceApplies(scope: string): boolean {
    return !this._isRemoteWriteScope(scope)
  },

  /** A hit is only CREDITED: a team save is never absorbed, not even into another team's engram. */
  _isTeamValidation(scope: string, _hit: Engram): boolean {
    return isSharedScope(scope)
  },

  _maxRecurrenceCommitment(): 'locked' | 'decided' {
    const cfg = this.config as { recurrence?: { max_commitment?: string } }
    return cfg.recurrence?.max_commitment === 'decided' ? 'decided' : 'locked'
  },

  _stepCommitment(c: Engram['commitment'] | undefined, lockBlocked: boolean): Engram['commitment'] {
    switch (c as string | undefined) {
      case undefined:   return 'leaning'
      case 'exploring': return 'leaning'
      case 'leaning':   return 'decided'
      case 'decided':   return lockBlocked || this._maxRecurrenceCommitment() === 'decided' ? 'decided' : 'locked'
      default:          return c
    }
  },

  _isTeamStoreBound(e: Engram): boolean {
    if (internalMetaOf(e)?._outbox) return true
    const teamStores = (this.config.stores ?? []).filter(s => !!s.url || s.shared === true)
    if (teamStores.some(s => isScopeWithin(e.scope, s.scope))) return true
    const storeScope = storeScopeOf(e)
    if (typeof storeScope === 'string' && teamStores.some(s => s.scope === storeScope)) return true
    return false
  },

  _isTeamsMemory(e: Engram): boolean {
    const held = storeScopeOf(e)
    return this._isTeamStoreBound(e) && (isSharedScope(e.scope) || (typeof held === 'string' && isSharedScope(held)))
  },

  async _promoteTeamCopy(hit: Engram, engrams: Engram[], scope: string, context: LearnContext | undefined, twin: Engram | null): Promise<Engram> {
    const source = this._buildSourceEntry(scope, context)
    const lockedAt = this._now().toISOString()
    const step = (e: Engram, lockBlocked: boolean, count: number): void => {
      e.commitment = this._stepCommitment(e.commitment, lockBlocked)
      if (e.commitment === 'locked' && !e.locked_at) {
        e.locked_at = lockedAt
        e.locked_reason = `${AUTO_LOCK_REASON_PREFIX}${count}x)`
      }
    }

    const origId = originalIdOf(hit)
    const sourceTension = this.hasUnresolvedTension(hit.id)
      || (typeof origId === 'string' && this.hasUnresolvedTension(origId))
    let hitCount = hit.recurrence_count ?? 0
    if (internalMetaOf(hit)?._outbox) {
      let row = engrams.find(e => e.id === hit.id)
      if (!row && this._primaryStore.loadByIds) row = (await this._primaryStore.loadByIds([hit.id]))[0]
      if (row) {
        row.recurrence_count = (row.recurrence_count ?? 0) + 1
        row.write_count = (row.write_count ?? 1) + 1
        row.sources = [...(row.sources ?? []), source]
        hitCount = row.recurrence_count - 1
        await this._updateEngrams(engrams, [row])
      }
    }

    if (twin) {
      twin.recurrence_count = (twin.recurrence_count ?? 0) + 1
      twin.write_count = (twin.write_count ?? 1) + 1
      twin.sources = [...(twin.sources ?? []), source]
      step(twin, sourceTension || this.hasUnresolvedTension(twin.id), twin.recurrence_count)
      await this._updateEngrams(engrams, [twin])
      await this._syncIndex()
      return twin
    }

    const now = this._now().toISOString()
    const ps = this._primaryStore
    const id = this._learnCanDelegate()
      ? await ps.nextEngramId!(engramIdDatePrefix(this._now()))
      : generateEngramId(engrams, this._mintedTodayIds(), this._now())
    this._rememberMintedId(id)
    const extNames = knownExtensionNames(this.paths.root)
    const nonInternalSd = hit.structured_data && typeof hit.structured_data === 'object'
      ? Object.fromEntries(
        Object.entries(hit.structured_data as Record<string, unknown>).filter(
          ([k]) => !k.startsWith('_') && !RESERVED_STRUCTURED_DATA_KEYS.has(k) && !extNames.has(k),
        ),
      )
      : undefined
    const copy: Engram = {
      ...this._buildEngramShape(hit.statement, 'global', {
        scope: 'global',
        type: hit.type,
        domain: hit.domain,
        tags: hit.tags,
        rationale: hit.rationale,
        knowledge_anchors: hit.knowledge_anchors?.length ? hit.knowledge_anchors : undefined,
        dual_coding: hit.dual_coding,
        derived_from: hit.id,
        commitment: hit.commitment,
        claim_class: hit.claim_class,
        verticals: hit.verticals,
        epistemic: hit.epistemic,
        reconsider_when: hit.reconsider_when,
        measured_under: hit.measured_under,
        structured_data: nonInternalSd && Object.keys(nonInternalSd).length > 0 ? nonInternalSd : undefined,
      } as LearnContext, now, {
        ...(hit.temporal?.valid_from ? { valid_from: hit.temporal.valid_from } : {}),
        ...(hit.temporal?.valid_until ? { valid_until: hit.temporal.valid_until } : {}),
      }, eid => this._ancestorsOf(engrams, eid), 'default'),
      id,
      ...(hit.contraindications?.length ? { contraindications: [...hit.contraindications] } : {}),
    }
    copy.recurrence_count = hitCount + 1
    copy.write_count = (hit.write_count ?? 1) + 1
    step(copy, sourceTension, copy.recurrence_count)
    copy.sources = [
      { scope: hit.scope, session_id: null, stored_at: now, promoted_from: hit.scope },
      source,
    ]
    const pass = await this._writePass(context)
    if (pass && !await this._mayPromote(pass, 'learn', copy)) return hit
    await this._appendEngram(engrams, copy)
    await this._syncIndex()
    this._appendHistory({
      event: 'engram_created',
      engram_id: id,
      timestamp: now,
      data: { type: copy.type, scope: 'global', source: copy.source, promoted_from: { engram_id: hit.id, scope: hit.scope } },
    })
    pass?.committed('learn', copy)
    return copy
  },

  async _mayPromote(pass: WritePass, operation: 'learn' | 'promote', row: Engram): Promise<boolean> {
    try {
      await pass.ask(operation, row, { hold: false })
      return true
    } catch (err) {
      if (!(err instanceof ExtensionRefusedError)) throw err
      logger.warning(`[plur:recurrence] ${row.id} was not promoted. ${err.message}`)
      return false
    }
  },

  async _findGlobalTwin(hit: Engram, engrams: Engram[]): Promise<Engram | null> {
    const same = sameContent(hit.statement)
    if (!same) return null
    if (this._learnCanDelegate()) {
      const ps = this._primaryStore
      return await findSameContent((hash, at) => ps.findActiveByContentHash!(hash, at), hit.statement, 'global')
    }
    return engrams.find(e => e.status === 'active' && e.scope === 'global'
      && e.id !== hit.id && same(e)) ?? null
  },

  // Readonly/remote fallback is defensive: learn paths never send such hits here.
  async _recordCrossScopeRecurrence(hit: Engram, engrams: Engram[], scope: string, context: LearnContext | undefined): Promise<Engram> {
    const previousScope = hit.scope
    const previousCommitment = hit.commitment
    const teamValidation = this._isTeamValidation(scope, hit)

    if ((hit.recurrence_count ?? 0) + 1 >= 2 && isSharedScope(hit.scope) && onLadder(hit)) {
      const twin = await this._findGlobalTwin(hit, engrams)
      if (twin || this._isTeamStoreBound(hit)) {
        return await this._promoteTeamCopy(hit, engrams, scope, context, twin)
      }
    }

    const sourceEntry: SourceEntry = this._buildSourceEntry(scope, context)
    if (teamValidation) sourceEntry.validated_by = scope
    const lockTimestamp = this._now().toISOString()
    // A memory in an unresolved contradiction never escalates to locked; escalation stops at decided.
    const lockBlockedByTension = this.hasUnresolvedTension(hit.id)
    const pass = await this._writePass(context)

    const promotable = async (e: Engram): Promise<boolean> => {
      if (!pass) return true
      const after = structuredClone(e)
      applyRecurrenceMutation(this, after, sourceEntry, lockTimestamp, lockBlockedByTension)
      if (after.scope === e.scope && after.commitment === e.commitment) return true
      return await this._mayPromote(pass, 'promote', after)
    }

    const primaryIdx = engrams.findIndex(e => e.id === hit.id)
    let persistedTo: PersistenceTarget
    let newRecurrence: number

    if (primaryIdx !== -1) {
      const target = engrams[primaryIdx]
      newRecurrence = applyRecurrenceMutation(this, target, sourceEntry, lockTimestamp, lockBlockedByTension, await promotable(target))
      await this._updateEngrams(engrams, [target])
      await this._syncIndex()
      persistedTo = 'primary'
      if (target !== hit) syncHitFromMutated(hit, target)
    } else {
      ({ persistedTo, newRecurrence } = await persistRecurrenceInSecondary(this, hit, sourceEntry, lockTimestamp, lockBlockedByTension, promotable))
    }

    if (hit.scope !== previousScope || hit.commitment !== previousCommitment || persistedTo === 'in-memory') {
      this._appendHistory({
        event: 'recurrence_detected',
        engram_id: hit.id,
        timestamp: lockTimestamp,
        data: {
          previous_scope: previousScope,
          new_scope: hit.scope,
          previous_commitment: previousCommitment ?? null,
          new_commitment: hit.commitment ?? null,
          recurrence_count: newRecurrence,
          from_scope: scope,
          persisted_to: persistedTo,
        },
      })
    }

    return hit
  },

  _isLlmDedupAvailable(): boolean {
    if (this._llmDisabledUntil !== null) {
      if (Date.now() < this._llmDisabledUntil) return false
      this._llmDisabledUntil = null
      this._llmFailures = []
    }
    return true
  },

  _recordLlmFailure(): void {
    const now = Date.now()
    this._llmFailures = this._llmFailures.filter(t => now - t < LLM_BREAKER_WINDOW_MS)
    this._llmFailures.push(now)
    if (this._llmFailures.length >= LLM_BREAKER_THRESHOLD) {
      this._llmDisabledUntil = now + LLM_BREAKER_COOLDOWN_MS
      logger.warning('LLM dedup circuit breaker tripped — disabled for 1 hour')
    }
  },

  _recordLlmSuccess(): void {
    const now = Date.now()
    this._llmFailures = this._llmFailures.filter(t => now - t < LLM_BREAKER_WINDOW_MS)
  },

  _incomingCarriesNewContent(hit: Engram, context: LearnContext | undefined): boolean {
    if (hasIncomingMetadataChange(hit, context)) return true
    const why = typeof context?.rationale === 'string' ? context.rationale.trim() : ''
    return why !== '' && why !== (hit.rationale ?? '').trim()
  },

  _reinforceEligible(e: Engram, scope: string): boolean {
    if (e.status !== 'active' || e.scope !== scope) return false
    if ((e.relations?.superseded_by?.length ?? 0) > 0) return false
    if (e.commitment === 'locked' || e.commitment === 'draft') return false
    if (isPackRow(e)) return false
    if (internalMetaOf(e)?._outbox || isRemoteOnlyQueued(e)) return false
    return true
  },
}
