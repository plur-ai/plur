import type { Plur } from '../index.js'


import { type ChangeRecord } from '../change-journal.js'
import { DEFAULT_PINNED_HARD_RATIO } from '../inject.js'
import { type Engram } from '../schemas/engram.js'
import { type LlmFunction } from '../types.js'
import { type PendingPinRequest, type PinActor, type PinDecision, PinDeniedError, type PinFitReport, computePinFitReport, pinDecision, pinRequestOf, withoutPinRequest } from '../pin-policy.js'
import { type PinApplyOutcome, type PinAuditProposal, auditPins as auditPinsImpl, planPinApply } from '../pin-audit.js'
import { parseNamespacedId } from '../engrams.js'
import { resolvePinningConfig, DEFAULT_INJECTION_BUDGET } from '../schemas/config.js'
export interface PinningMethods {
  /** Set the default actor when calls omit `actor` (`agent` for MCP, `owner` for CLI, `undefined` to clear). */
  setDefaultActor(actor: PinActor | undefined): void

  /** What `pinning.agents` decides for a pin by this caller (`owner` is always allowed). */
  pinPolicyFor(actor?: PinActor): PinDecision

  /** @internal */
  _pinDecisionFor(actor: PinActor | undefined): PinDecision

  /** @internal */
  _remotePinRefusal(id: string, via: string): PinDeniedError

  /** Engrams awaiting owner pin approval (`pinning.agents: request`), oldest first. */
  pendingPinRequests(): Promise<PendingPinRequest[]>

  /** Approve a pending pin request and pin the engram (owner action: restricted actors are refused). */
  approvePinRequest(id: string, options?: { actor?: PinActor }): Promise<Engram | null>

  /** Reject a pending pin request, leaving the engram unpinned. */
  rejectPinRequest(id: string, options?: { actor?: PinActor }): Promise<Engram | null>

  /** @internal */
  _pinReviewActor(id: string, verb: 'approve' | 'reject', given?: PinActor): PinActor | undefined

  /** Set a pinned engram's injection priority (1–100, higher loads first; refuses unpinned engrams). */
  setPinPriority(id: string, priority: number, options?: { actor?: PinActor }): Promise<Engram | null>

  /** Report pinned engrams' priority, token cost, and fit against the injection budget share. */
  pinFitReport(options?: { budget?: number }): Promise<PinFitReport>

  /** Ask `llm` to classify local pins as every-task vs situational and propose short forms (read-only). */
  auditPins(llm: LlmFunction, options?: { model?: string; batchSize?: number; onProgress?: (done: number, total: number) => void }): Promise<PinAuditProposal>

  /** Apply a reviewed pin audit proposal as one undoable journalled change (`limit` caps applied items). */
  applyPinAudit(proposal: PinAuditProposal, options?: { limit?: number; actor?: PinActor; ownerConfirmed?: boolean }): Promise<{ change: ChangeRecord | null; outcomes: PinApplyOutcome[] }>
}

export const pinningMethods: PinningMethods & ThisType<Plur> = {
  setDefaultActor(actor: PinActor | undefined): void {
    if (actor !== undefined && actor !== 'owner' && actor !== 'agent') {
      throw new TypeError(`plur.setDefaultActor: actor must be "owner" or "agent", got ${String(actor)}`)
    }
    this._defaultActor = actor
  },

  pinPolicyFor(actor?: PinActor): PinDecision {
    return this._pinDecisionFor(actor)
  },

  _pinDecisionFor(actor: PinActor | undefined): PinDecision {
    // The owner may set pinning.agents while this process runs (a long-lived
    // MCP server): decide from the file as it is now, not as it was loaded.
    this.reloadConfigIfChanged()
    return pinDecision(this.config, actor ?? this._defaultActor)
  },

  _remotePinRefusal(id: string, via: string): PinDeniedError {
    return new PinDeniedError(id, `${via}:remote`,
      `${id} is a team-store row, and this install reserves pinning for the owner (pinning.agents: `
      + `${resolvePinningConfig(this.config).agents}); a pin request cannot be recorded on a team-store row, so it was not pinned. `
      + 'Ask the owner to pin it with `plur pin <id>`.')
  },

  async pendingPinRequests(): Promise<PendingPinRequest[]> {
    const out: PendingPinRequest[] = []
    for (const e of await this._readCorpus()) {
      if (e.status !== 'active') continue
      const request = pinRequestOf(e)
      if (request) out.push({ id: e.id, statement: e.statement, scope: e.scope, request })
    }
    return out.sort((a, b) => a.request.requested_at < b.request.requested_at ? -1 : a.request.requested_at > b.request.requested_at ? 1 : 0)
  },

  async approvePinRequest(id: string, options?: { actor?: PinActor }): Promise<Engram | null> {
    this._remoteOnlyRefuseLocalStore('Approving a pin request (run it outside the remote-only folder)')
    const actor = this._pinReviewActor(id, 'approve', options?.actor)
    const row = (await this._loadTargeted([id])).find(e => e.id === id)
    if (!row) return null
    const request = pinRequestOf(row)
    if (!request) throw new Error(`${id} has no pending pin request.`)
    const pinned = await this.setPinned(id, true, { scope: 'primary', actor })
    if (!pinned || pinned.pinned !== true) return pinned
    if (request.tier === undefined && request.priority === undefined) return pinned
    return await this._updateEngramReturning({
      ...pinned,
      ...(request.tier ? { pinned_tier: request.tier } : {}),
      ...(request.priority !== undefined ? { pinned_priority: request.priority } : {}),
    } as Engram, { actor })
  },

  async rejectPinRequest(id: string, options?: { actor?: PinActor }): Promise<Engram | null> {
    this._remoteOnlyRefuseLocalStore('Rejecting a pin request (run it outside the remote-only folder)')
    const actor = this._pinReviewActor(id, 'reject', options?.actor)
    const row = (await this._loadTargeted([id])).find(e => e.id === id)
    if (!row) return null
    if (!pinRequestOf(row)) throw new Error(`${id} has no pending pin request.`)
    return await this._updateEngramReturning(
      withoutPinRequest(row as unknown as Record<string, unknown>) as unknown as Engram, { actor })
  },

  _pinReviewActor(id: string, verb: 'approve' | 'reject', given?: PinActor): PinActor | undefined {
    const actor = given ?? this._defaultActor
    if (this._pinDecisionFor(actor) !== 'allow') {
      throw new PinDeniedError(id, `${verb}:pin_request`,
        `Reviewing a pin request is an owner action on this install (pinning.agents: ${resolvePinningConfig(this.config).agents}), `
        + `so ${id}'s request was not ${verb === 'approve' ? 'approved' : 'rejected'}. The owner runs \`plur pin review ${verb} ${id}\`.`)
    }
    return actor
  },

  async setPinPriority(id: string, priority: number, options?: { actor?: PinActor }): Promise<Engram | null> {
    if (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 1 || priority > 100) {
      throw new TypeError(`plur.setPinPriority: priority must be an integer from 1 to 100, got ${String(priority)}`)
    }
    const row = await this.rowForChange(id)
    if (!row) return null
    if (row.pinned !== true) throw new Error(`${id} is not pinned; pin it first (plur pin ${id}).`)
    return await this._updateEngramReturning({ ...row, pinned_priority: priority } as Engram, { actor: options?.actor })
  },

  async pinFitReport(options?: { budget?: number }): Promise<PinFitReport> {
    this.reloadConfigIfChanged()
    return computePinFitReport(await this.listPinned(), {
      budget: options?.budget ?? this.config.injection_budget ?? DEFAULT_INJECTION_BUDGET,
      pinnedRatio: this.config.injection?.pinned_ratio ?? 0.5,
      hardRatio: this.config.injection?.pinned_hard_ratio ?? DEFAULT_PINNED_HARD_RATIO,
    })
  },

  async auditPins(llm: LlmFunction, options?: { model?: string; batchSize?: number; onProgress?: (done: number, total: number) => void }): Promise<PinAuditProposal> {
    // It sends the personal store's pins to a model (a pin audit acts on locally owned pins only).
    this._remoteOnlyRefuseLocalStore('A pin audit (run it outside the remote-only folder)')
    const local = (await this.listPinned()).filter(e => !parseNamespacedId(e.id)
      && (e as { _pack?: unknown })._pack === undefined && !e.pack && (e as { _storeScope?: unknown })._storeScope === undefined)
    return await auditPinsImpl(local, llm, options)
  },

  async applyPinAudit(proposal: PinAuditProposal, options?: { limit?: number; actor?: PinActor; ownerConfirmed?: boolean }): Promise<{ change: ChangeRecord | null; outcomes: PinApplyOutcome[] }> {
    let outcomes: Array<PinApplyOutcome & { row?: Engram }> = []
    const record = await this.beginChange('pins.apply', {
      actor: options?.actor ?? this._defaultActor ?? null,
      proposal_created_at: proposal.created_at,
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    }, { ownerConfirmed: options?.ownerConfirmed }).apply(tx => {
      // The proposal file is editable: a short form is scanned like any
      // write before it replaces a statement.
      outcomes = planPinApply(proposal, id => tx.get(id), {
        limit: options?.limit,
        now: this._now().toISOString(),
        admit: (text, scope) => {
          const admission = this.admitWrite({ operation: 'pin_short_form', caller: 'plur.applyPinAudit', statement: text, scope })
          if (!admission.ok) {
            return {
              refused: admission.code === 'empty' ? 'empty short form'
                : admission.code === 'credential' || admission.code === 'scan_truncated'
                  ? 'the short form would carry a secret or sensitive text this scope may not hold'
                  : admission.reason,
            }
          }
          return admission.offending.length > 0
            ? { refused: 'the short form would carry a secret or sensitive text this scope may not hold' }
            : { statement: admission.statement! }
        },
      })
      for (const o of outcomes) if (o.row) tx.put(o.row)
    })
    return {
      change: record.rows.length > 0 ? record : null,
      outcomes: outcomes.map(({ row: _row, ...o }) => o),
    }
  },
}
