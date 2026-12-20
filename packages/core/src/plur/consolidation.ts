import { dropForgottenQuotes } from '../forgotten-quotes.js'
import { redactPlanFiles } from '../plan-files.js'
import { dropProfileOf } from '../profile.js'
import { ExtensionRefusedError } from '../extensions/report.js'
import { updateOperation } from './write-pass.js'
import { isLockedMemoryError, isOwnerLocked, lockedForgetError, meaningChange, type OwnerConfirmedOption } from '../locked.js'
import * as fs from 'fs'
import type { Plur } from '../index.js'


import {
  CONSOLIDATE_QUEUE_FILE, CONSOLIDATE_QUEUE_KEEP_ENTRIES, CONSOLIDATE_QUEUE_MAX_BYTES,
  PARAPHRASE_QUEUE_THRESHOLD, type StoreHealth, blockKeyFor, groupBy, nightlySeed, seededSample,
} from '../prng.js'
import type { PlurConfig } from '../schemas/config.js'
import type { WriteAdmission, WriteRequest } from '../write-gate.js'
import type { HistoryEvent } from '../history-core.js'
import { CHANGE_JOURNAL_FILE, ChangeAlreadyUndoneError, ChangeConflictError, ChangeJournalError, ChangeJournalUnsupportedError, ChangeNotFoundError, type ChangeRecord, ChangeRedactedError, type ChangeRowSnapshot, type ChangeTx, type PendingChange, UNDO_BOOKKEEPING_FIELDS, type UndoChangeOptions, canonicalRow, carryIgnoredFields, findUndoConflicts, isRedactedRow, journalBegin, journalCommit, newChangeId, readChangeJournal, redactChangeJournal } from '../change-journal.js'
import { type Engram } from '../schemas/engram.js'
import { PinDeniedError, asPinRequested, buildPinRequest, isPinEscalation, isPinTransition, pinEscalationDenied } from '../pin-policy.js'
import { parseNamespacedId } from '../engrams.js'
import { isRemoteOnlyQueued } from '../remote-only-rows.js'
import { join } from 'path'
import { atomicWrite } from '../atomic-write.js'
import { resolveLearnConfig } from '../schemas/config.js'
import type { ReinforcementInfo } from './types.js'

/** Narrow host capabilities exposed to `@plur-ai/ext-consolidate`. */
export interface ConsolidateHost {
  readonly root: string
  readonly config: PlurConfig
  readonly readonly: boolean
  readonly embeddingsDisabled: boolean
  reloadConfigIfChanged(): void
  now(): Date
  remoteOnlyRefuseLocalStore(what: string): void
  isRemoteBackedScope(scope: string): boolean
  assertChangeJournalSupported(): void
  loadPrimary(): Promise<Engram[]>
  loadAll(): Promise<Engram[]>
  engramVectors(eligible: Engram[], opts?: { embedMissing?: boolean; disabled?: boolean }): Promise<{ vectors: Map<string, Float32Array>; missing: string[] }>
  idsInUse(): Promise<string[]>
  rememberMintedId(id: string): void
  appendHistory(event: HistoryEvent): void
  dropQuotes(ids: readonly string[]): string[]
  consolidationExclusion(engram: Engram): string | null
  admitWrite(request: WriteRequest): WriteAdmission
  beginChange(kind: string, meta?: Record<string, unknown>, options?: OwnerConfirmedOption): PendingChange
}

type PreviewedChangePlan<T> = {
  decide: (get: (id: string) => Engram | undefined, all: () => Engram[]) => T
  hasChanges: (result: T) => boolean
  stage: (tx: ChangeTx, result: T) => void
}

export interface ConsolidationMethods {
  /** Start an undoable change of the primary store; runs once when `apply(fn)` executes under the store lock. */
  beginChange(kind: string, meta?: Record<string, unknown>, options?: OwnerConfirmedOption): PendingChange

  /**
   * Undo a journalled change by restoring before-snapshots in one locked write.
   * Refuses with {@link ChangeConflictError}, writing nothing, if any touched row no longer matches.
   */
  undoChange(changeId: string, options?: UndoChangeOptions): Promise<ChangeRecord>

  /**
   * Redact change-journal snapshots for these IDs so forgotten, compacted, or secret-bearing rows
   * must not live on in undo history. Returns how many snapshots changed.
   */
  redactChangeJournal(ids: readonly string[]): Promise<number>

  /** @internal */
  _dropForgottenText(row: Pick<Engram, 'id' | 'statement'>): Promise<string[]>

  /** @internal */
  _dropQuotes(ids: readonly string[]): string[]

  /** Every journalled change, oldest first. */
  listChanges(): ChangeRecord[]

  /** One journalled change, or null. */
  getChange(changeId: string): ChangeRecord | null

  /** @internal */
  _consolidationExclusion(e: Engram): string | null

  /** @internal */
  _queueParaphrases(id: string, scope: string, neighbours: ReadonlyArray<{ id: string; score: number; scope?: string }>): number

  /** @internal */
  _reinforceExactEnabled(context?: { reinforce_exact_default?: boolean }): boolean

  /** Narrow host bridge for `@plur-ai/ext-consolidate`. */
  consolidateHost(): ConsolidateHost

  /** Read-only store health metrics (size, sampled near-copy share, pin budget load) for `plur status`. */
  storeHealth(options?: { sampleSize?: number; seed?: string; now?: Date }): Promise<StoreHealth>

  /** Return write-time reinforcement metadata attached to a `learn`/`learnRouted` result, or null. */
  reinforcementOf(engram: object): ReinforcementInfo | null

  /** @internal */
  _assertChangeJournalSupported(): void

  /** @internal */
  _assertChangeRowLocal(row: Engram): void

  /** @internal */
  _applyChange(id: string, kind: string, meta: Record<string, unknown>, fn: (tx: ChangeTx & { put(engram: Engram, index?: number): void }) => void | Promise<void>, options?: OwnerConfirmedOption): Promise<ChangeRecord>

  /** @internal */
  _applyPreviewedChange<T>(kind: string, meta: Record<string, unknown>, plan: PreviewedChangePlan<T>, options?: OwnerConfirmedOption): Promise<{ change: ChangeRecord | null; result: T }>
}

export const consolidationMethods: ConsolidationMethods & ThisType<Plur> = {
  beginChange(kind: string, meta: Record<string, unknown> = {}, options: OwnerConfirmedOption = {}): PendingChange {
    const id = newChangeId(this._now())
    let used = false
    return {
      id,
      kind,
      meta,
      apply: async (fn) => {
        if (used) throw new ChangeJournalError(`Change ${id} was already applied.`)
        used = true
        return await this._applyChange(id, kind, meta, fn, options)
      },
    }
  },

  async _applyPreviewedChange<T>(
    kind: string,
    meta: Record<string, unknown>,
    plan: PreviewedChangePlan<T>,
    options?: OwnerConfirmedOption,
  ): Promise<{ change: ChangeRecord | null; result: T }> {
    const primary = await this._loadCached(this.paths.engrams)
    const index = new Map(primary.map(e => [e.id, e]))
    const preview = plan.decide(id => index.get(id), () => primary)
    if (!plan.hasChanges(preview)) return { change: null, result: preview }
    let inLock!: T
    const change = await this.beginChange(kind, meta, options).apply(tx => {
      inLock = plan.decide(id => tx.get(id), () => tx.all())
      plan.stage(tx, inLock)
    })
    return { change, result: inLock }
  },

  async undoChange(changeId: string, options: UndoChangeOptions = {}): Promise<ChangeRecord> {
    const ignore = options.ignoreFields ?? UNDO_BOOKKEEPING_FIELDS
    const undoId = newChangeId(this._now())
    return await this._applyChange(undoId, 'undo', { undoes: changeId }, (tx) => {
      // Read under the lock, so a concurrent undo of the same change sees the first one's record.
      const record = readChangeJournal(this.paths.root).find(r => r.id === changeId)
      if (!record) throw new ChangeNotFoundError(changeId)
      if (record.undone_by) throw new ChangeAlreadyUndoneError(changeId, record.undone_by)
      const redacted = record.rows.filter(r => isRedactedRow(r.before) || isRedactedRow(r.after)).map(r => r.id)
      if (redacted.length > 0) throw new ChangeRedactedError(changeId, redacted)
      const current = new Map<string, Engram>()
      for (const row of record.rows) {
        const now = tx.get(row.id)
        if (now) current.set(row.id, now)
      }
      const conflicts = findUndoConflicts(record, current, ignore)
      if (conflicts.length > 0) throw new ChangeConflictError(changeId, conflicts)
      // Re-inserts go in ascending original position so each lands where it was.
      const rows = [...record.rows].sort((x, y) => (x.index ?? Infinity) - (y.index ?? Infinity))
      for (const row of rows) {
        if (row.before === null) { tx.remove(row.id); continue }
        const restored = structuredClone(row.before) as Record<string, unknown>
        const now = current.get(row.id) as Record<string, unknown> | undefined
        if (now) carryIgnoredFields(restored, now, (row.after ?? undefined) as Record<string, unknown> | undefined, ignore)
        tx.put(restored as Engram, row.index ?? undefined)
      }
    }, options)
  },

  async _dropForgottenText(row: Pick<Engram, 'id' | 'statement'>): Promise<string[]> {
    const left: string[] = []
    try {
      dropProfileOf(this.paths.root, new Set([row.id]))
      await this.redactChangeJournal([row.id])
    } catch (err) {
      left.push(`the change journal could not be redacted for ${row.id}: ${(err as Error).message}. Its earlier content may still be in ${CHANGE_JOURNAL_FILE}; run forget again once the cause is fixed.`)
    }
    left.push(...this._dropQuotes([row.id]))
    for (const file of redactPlanFiles(this.paths.root, [row.id], [row.statement])) left.push(`${file} still quotes ${row.id} and could not be rewritten; delete it.`)
    return left
  },

  _dropQuotes(ids: readonly string[]): string[] {
    // A remote-only folder leaves the personal files alone.
    if (ids.length === 0 || this._remoteOnly || this._readonly) return []
    try {
      dropForgottenQuotes(this.paths.root, new Set(ids.flatMap(id => [...this._idWithOldForms(id)])))
      return []
    } catch (err) {
      return [`the contradiction records may still quote ${ids.join(', ')}: ${(err as Error).message}. Run \`plur migrate\` once the cause is fixed.`]
    }
  },

  async redactChangeJournal(ids: readonly string[]): Promise<number> {
    this._assertWritable()
    // The journal holds personal rows in full: never touched from a remote-only folder.
    this._remoteOnlyRefuseLocalStore('Redacting the change journal (run it outside the remote-only folder)')
    if (ids.length === 0) return 0
    return await this._withStoreLock(this.paths.engrams, async () => {
      // Rows the store still holds are not pulled in as derived content.
      const held = new Set((await this._primaryStore.load()).map(e => e.id))
      return redactChangeJournal(this.paths.root, ids, { held: id => held.has(id) })
    })
  },

  listChanges(): ChangeRecord[] {
    // The journal holds personal rows in full: never read from a remote-only folder.
    this._remoteOnlyRefuseLocalStore('Reading the change journal (run it outside the remote-only folder)')
    return readChangeJournal(this.paths.root)
  },

  getChange(changeId: string): ChangeRecord | null {
    this._remoteOnlyRefuseLocalStore('Reading the change journal (run it outside the remote-only folder)')
    return readChangeJournal(this.paths.root).find(r => r.id === changeId) ?? null
  },

  _consolidationExclusion(e: Engram): string | null {
    if (e.status !== 'active') return 'inactive'
    if ((e.relations?.superseded_by?.length ?? 0) > 0) return 'superseded'
    if (e.commitment === 'draft') return 'draft'
    if (e.pack) return 'pack'
    if (parseNamespacedId(e.id) || (e as { _storeScope?: string })._storeScope !== undefined) return 'other_store'
    if ((e as { structured_data?: { _outbox?: unknown } }).structured_data?._outbox || isRemoteOnlyQueued(e)) return 'queued'
    if (typeof e.scope !== 'string' || this._isRemoteBackedScope(e.scope)) return 'team_scope'
    return null
  },

  _queueParaphrases(id: string, scope: string, neighbours: ReadonlyArray<{ id: string; score: number; scope?: string }>): number {
    const hits = neighbours.filter(n => n.id !== id && n.score >= PARAPHRASE_QUEUE_THRESHOLD && (n.scope === undefined || n.scope === scope))
    if (hits.length === 0) return 0
    try {
      if (this._remoteOnly) return 0
      const at = this._now().toISOString()
      const fresh = hits.map(n => JSON.stringify({ at, id, neighbour_id: n.id, score: Number(n.score.toFixed(4)), scope }))
      const path = join(this.paths.root, CONSOLIDATE_QUEUE_FILE)
      const add = fresh.join('\n') + '\n'
      let size = 0
      try { size = fs.statSync(path).size } catch { /* no queue yet */ }
      if (size + Buffer.byteLength(add) <= CONSOLIDATE_QUEUE_MAX_BYTES) {
        fs.appendFileSync(path, add, { encoding: 'utf8', mode: 0o600 })
      } else {
        // At the cap: rewrite with one entry per pair, newest kept.
        atomicWrite(path, compactParaphraseQueue([...(readQueueTail(path) ?? '').split('\n'), ...fresh]), { mode: 0o600 })
      }
      return hits.length
    } catch { return 0 }
  },

  _reinforceExactEnabled(context?: { reinforce_exact_default?: boolean }): boolean {
    const configured = (this.config as { learn?: { reinforce_exact?: boolean } }).learn?.reinforce_exact
    if (typeof configured === 'boolean') return configured
    if (typeof context?.reinforce_exact_default === 'boolean') return context.reinforce_exact_default
    return resolveLearnConfig(this.config).reinforce_exact
  },

  consolidateHost(): ConsolidateHost {
    this._remoteOnlyRefuseLocalStore('Consolidating the local store (run it outside the remote-only folder)')
    const host = this
    return {
      root: this.paths.root,
      get config() { return host.config },
      get readonly() { return host._readonly },
      get embeddingsDisabled() { return host._embeddingsDisabled },
      reloadConfigIfChanged: () => this.reloadConfigIfChanged(),
      now: () => this._now(),
      remoteOnlyRefuseLocalStore: what => this._remoteOnlyRefuseLocalStore(what),
      isRemoteBackedScope: scope => this._isRemoteBackedScope(scope),
      assertChangeJournalSupported: () => this._assertChangeJournalSupported(),
      loadPrimary: () => this._primaryStore.load(),
      loadAll: () => this._loadAllEngrams(),
      engramVectors: async (eligible, opts) => {
        const { engramVectors } = await import('../embeddings.js')
        return engramVectors(eligible, this.paths.root, opts)
      },
      idsInUse: () => this._idsInUse(),
      rememberMintedId: id => this._rememberMintedId(id),
      appendHistory: event => this._appendHistory(event),
      dropQuotes: ids => this._dropQuotes(ids),
      consolidationExclusion: e => this._consolidationExclusion(e),
      admitWrite: request => this.admitWrite(request),
      beginChange: (kind, meta, opts) => this.beginChange(kind, meta, opts),
    }
  },

  async storeHealth(options: { sampleSize?: number; seed?: string; now?: Date } = {}): Promise<StoreHealth> {
    this._remoteOnlyRefuseLocalStore('Reading store health (run it outside the remote-only folder)')
    const corpus = await this._primaryStore.load()
    const active = corpus.filter(e => e.status === 'active')
    const eligible = corpus.filter(e => !this._consolidationExclusion(e))
    const seed = options.seed ?? nightlySeed(options.now ?? this._now())
    let near_copy: StoreHealth['near_copy']
    const { engramVectors, cosineSimilarity } = await import('../embeddings.js')
    const { vectors, embedder } = await engramVectors(eligible, this.paths.root, { embedMissing: false, disabled: this._embeddingsDisabled })
    if (!embedder) {
      near_copy = { available: false, reason: 'embeddings are off or the embedder is unavailable' }
    } else if (vectors.size < 2) {
      near_copy = { available: false, reason: 'the embedding cache holds no vectors for this store yet (run a recall or `plur consolidate --plan` first)' }
    } else {
      const withVector = eligible.filter(e => vectors.has(e.id))
      const byBlock = groupBy(withVector, blockKeyFor)
      const sample = seededSample(withVector.map(e => e.id).sort(), seed, options.sampleSize ?? 100)
      const byId = new Map(withVector.map(e => [e.id, e]))
      let at90 = 0
      let at85 = 0
      for (const id of sample) {
        const e = byId.get(id)!
        const v = vectors.get(id)!
        let best = -1
        for (const o of byBlock.get(blockKeyFor(e)) ?? []) {
          if (o.id === id) continue
          const s = cosineSimilarity(v, vectors.get(o.id)!)
          if (s > best) best = s
        }
        if (best >= 0.9) at90++
        if (best >= 0.85) at85++
      }
      near_copy = {
        available: true, seed, sample_size: sample.length, with_vector: withVector.length, eligible: eligible.length,
        share_090: sample.length ? Number((at90 / sample.length).toFixed(4)) : 0,
        share_085: sample.length ? Number((at85 / sample.length).toFixed(4)) : 0,
      }
    }
    const q = await this.pinnedQuota()
    return {
      rows: corpus.length,
      active: active.length,
      near_copy,
      pins: { count: q.count, tokens: q.used, share_tokens: q.quota, pinned_ratio: this.config.injection?.pinned_ratio ?? 0.5, over_share: q.used > q.quota },
    }
  },

  reinforcementOf(engram: object): ReinforcementInfo | null {
    return this._reinforced.get(engram) ?? null
  },

  _assertChangeJournalSupported(): void {
    this._assertWritable()
    this._remoteOnlyRefuseLocalStore('Applying or undoing a journalled change (run it outside the remote-only folder)')
    if (this._basePrimaryStore.kind !== 'yaml') {
      throw new ChangeJournalUnsupportedError(
        `Undoable changes need the local YAML primary store; this instance uses "${this._basePrimaryStore.kind}".`,
      )
    }
  },

  _assertChangeRowLocal(row: Engram): void {
    if (!row || typeof row.id !== 'string' || !row.id) throw new ChangeJournalError('A change row needs an id.')
    if (parseNamespacedId(row.id)) {
      throw new ChangeJournalUnsupportedError(`${row.id} names a secondary or team store; changes act on the local primary store only.`)
    }
    if ((row as { pack?: unknown }).pack) {
      throw new ChangeJournalUnsupportedError(`${row.id} belongs to pack "${String((row as { pack?: unknown }).pack)}"; changes act on locally owned rows only.`)
    }
    if (typeof row.scope === 'string' && this._isRemoteBackedScope(row.scope)) {
      throw new ChangeJournalUnsupportedError(`${row.id} has scope "${row.scope}", which a team store serves; changes act on locally owned scopes only.`)
    }
  },

  async _applyChange(
    id: string,
    kind: string,
    meta: Record<string, unknown>,
    fn: (tx: ChangeTx & { put(engram: Engram, index?: number): void }) => void | Promise<void>,
    options: OwnerConfirmedOption = {},
  ): Promise<ChangeRecord> {
    this._assertChangeJournalSupported()
    this.reloadConfigIfChanged()
    // An undo puts back what was there, so nobody is asked about it.
    const pass = await this._writePass({ actor: typeof meta.actor === 'string' ? meta.actor : undefined })
    return await this._withStoreLock(this.paths.engrams, async () => {
      // Authoritative read under the lock: the snapshots are exactly what this write replaces.
      const corpus = await this._primaryStore.load()
      const position = new Map<string, number>()
      corpus.forEach((e, i) => position.set(e.id, i))
      const staged = new Map<string, { row: Engram | null; index?: number }>()
      const order: string[] = []
      const currentRow = (rid: string): Engram | undefined => {
        const s = staged.get(rid)
        if (s) return s.row ?? undefined
        const i = position.get(rid)
        return i === undefined ? undefined : corpus[i]
      }
      const stage = (rid: string, row: Engram | null, index?: number) => {
        if (!staged.has(rid)) order.push(rid)
        staged.set(rid, { row, index })
      }
      const tx = {
        get: (rid: string) => {
          const r = currentRow(rid)
          return r ? structuredClone(r) : undefined
        },
        all: () => {
          const out = corpus.map(e => currentRow(e.id)).filter((e): e is Engram => !!e)
          for (const rid of order) if (!position.has(rid) && staged.get(rid)!.row) out.push(staged.get(rid)!.row!)
          return out.map(e => structuredClone(e))
        },
        put: (engram: Engram, index?: number) => {
          this._assertChangeRowLocal(engram)
          stage(engram.id, structuredClone(engram), index)
        },
        remove: (rid: string) => {
          if (currentRow(rid) === undefined) throw new ChangeJournalError(`Cannot remove ${rid}: no such row in the primary store.`)
          stage(rid, null)
        },
      }
      await fn(tx)

      // A locked memory is changed or removed only with the owner's
      // confirmation. The one removal let through is an undo taking back a row
      // its change had created.
      if (options.ownerConfirmed !== true) {
        for (const rid of order) {
          const i = position.get(rid)
          if (i === undefined || !isOwnerLocked(corpus[i])) continue
          const next = staged.get(rid)!.row
          if (next === null && kind === 'undo') continue
          const change = next === null ? 'status' : meaningChange(corpus[i], next)
          if (change) throw lockedForgetError(rid, `changing its ${change}`, this.paths.root)
        }
      }

      // Agent pinning: a staged row that turns into a pin
      // follows `pinning.agents` for the change's actor (`meta.actor`). An
      // undo restores its before-snapshot as it was and is not policed.
      if (kind !== 'undo') {
        const actor = meta.actor === 'owner' || meta.actor === 'agent' ? meta.actor : undefined
        for (const rid of order) {
          const s = staged.get(rid)!
          const i = position.get(rid)
          const prior = i === undefined ? null : corpus[i]
          // A stronger pin on an existing pin follows the policy too.
          if (s.row && isPinEscalation(prior, s.row)) {
            const escalation = this._pinDecisionFor(actor)
            if (escalation !== 'allow') throw pinEscalationDenied(rid, `change:${kind}`, escalation)
          }
          if (!s.row || !isPinTransition(prior, s.row)) continue
          const decision = this._pinDecisionFor(actor)
          if (decision === 'deny') throw new PinDeniedError(rid, `change:${kind}`)
          if (decision === 'request') {
            s.row = asPinRequested(s.row, buildPinRequest(actor ?? this._defaultActor, `change:${kind}`, {
              tier: (s.row as { pinned_tier?: 'hard' | 'soft' }).pinned_tier,
              priority: (s.row as { pinned_priority?: number }).pinned_priority,
              requested_at: this._now().toISOString(),
            }))
          }
        }
      }

      // Extensions are asked about every row the change adds or rewrites, not
      // about those it retires. A change is all or nothing, and holding one of
      // its rows would take the others' memories away: one no, or one hold,
      // refuses the change.
      if (pass && kind !== 'undo') {
        for (const rid of order) {
          const row = staged.get(rid)!.row
          const i = position.get(rid)
          const prior = i === undefined ? null : corpus[i]
          if (!row || row.status === 'retired') continue
          await pass.ask(prior ? updateOperation(prior, row) : 'learn', row, { hold: false })
        }
      }

      const at = this._now().toISOString()
      const rows: ChangeRowSnapshot[] = order.map(rid => {
        const i = position.get(rid)
        return {
          id: rid,
          index: i ?? staged.get(rid)!.index ?? null,
          before: i === undefined ? null : structuredClone(corpus[i]),
          after: staged.get(rid)!.row,
        }
      })
      // Rows that were absent before and are absent after (created then removed) touch nothing.
      const effective = rows.filter(r => r.before !== null || r.after !== null)

      // Build the new corpus: replace or drop in place, then insert rows that
      // were absent — at their requested position (an undo putting a removed
      // row back) or at the end (a create), in staging order.
      const next: Engram[] = []
      for (const e of corpus) {
        const s = staged.get(e.id)
        if (!s) next.push(e)
        else if (s.row) next.push(s.row)
      }
      const inserts = order.filter(rid => !position.has(rid) && staged.get(rid)!.row)
      const positioned = inserts.filter(rid => staged.get(rid)!.index !== undefined)
        .sort((x, y) => staged.get(x)!.index! - staged.get(y)!.index!)
      for (const rid of positioned) next.splice(Math.min(staged.get(rid)!.index!, next.length), 0, staged.get(rid)!.row!)
      for (const rid of inserts) if (staged.get(rid)!.index === undefined) next.push(staged.get(rid)!.row!)

      journalBegin(this.paths.root, { id, kind, meta, at, rows: effective })
      if (effective.length > 0) {
        const removes = effective.some(r => r.after === null)
        await this._writeEngrams(this.paths.engrams, next, { allowShrink: removes })
        await this._syncIndex()
      }
      // Record what is really stored now (the loader may normalise a row), so
      // undo compares against the disk, not against what was staged.
      const stored = new Map((await this._primaryStore.load()).map(e => [e.id, e]))
      const adjusted: Record<string, Engram | null> = {}
      for (const r of effective) {
        const now = stored.get(r.id) ?? null
        if (canonicalRow(now) !== canonicalRow(r.after)) { adjusted[r.id] = now; r.after = now }
      }
      journalCommit(this.paths.root, id, adjusted, this._now().toISOString())
      // History is the audit trail, never a gate on the write.
      for (const r of effective) {
        // A row the change took to `retired` (consolidation retiring an
        // original) is a retirement, not an update.
        const retiredNow = r.after !== null && r.after.status === 'retired' && r.before?.status !== 'retired'
        try {
          this._appendHistory({
            event: r.before === null ? 'engram_created' : (r.after === null || retiredNow) ? 'engram_retired' : 'engram_updated',
            engram_id: r.id,
            timestamp: at,
            data: { via: kind === 'undo' ? 'change_undo' : 'change', change_id: id, kind, ...(r.after === null ? { removed: true } : {}) },
          })
        } catch { /* see above */ }
        const row = r.after ?? r.before
        if (row) pass?.committed(r.after === null || retiredNow ? 'forget' : r.before === null ? 'learn' : 'update', row)
      }
      return { id, kind, meta, at, state: 'committed' as const, rows: effective }
    })
  },
}

/**
 * The last {@link CONSOLIDATE_QUEUE_MAX_BYTES} of the paraphrase queue, from
 * the first whole line; null when there is no queue.
 */
function readQueueTail(path: string): string | null {
  let fd: number
  try { fd = fs.openSync(path, 'r') } catch { return null }
  try {
    const size = fs.fstatSync(fd).size
    const start = Math.max(0, size - CONSOLIDATE_QUEUE_MAX_BYTES)
    const buf = Buffer.alloc(size - start)
    let off = 0
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, start + off)
      if (n <= 0) break
      off += n
    }
    const text = buf.subarray(0, off).toString('utf8')
    if (start === 0) return text
    const nl = text.indexOf('\n')
    return nl < 0 ? '' : text.slice(nl + 1)
  } finally { fs.closeSync(fd) }
}

/** Queue lines deduped by pair (either order; the newest kept), oldest dropped past the keep limit. */
function compactParaphraseQueue(lines: readonly string[]): string {
  const byPair = new Map<string, string>()
  for (const line of lines) {
    if (!line.trim()) continue
    let q: { id?: unknown; neighbour_id?: unknown }
    try { q = JSON.parse(line) } catch { continue }
    if (typeof q.id !== 'string') continue
    const nb = typeof q.neighbour_id === 'string' ? q.neighbour_id : ''
    const key = q.id < nb ? `${q.id}\u0000${nb}` : `${nb}\u0000${q.id}`
    byPair.delete(key)
    byPair.set(key, line)
  }
  const kept = [...byPair.values()].slice(-CONSOLIDATE_QUEUE_KEEP_ENTRIES)
  return kept.length > 0 ? kept.join('\n') + '\n' : ''
}
