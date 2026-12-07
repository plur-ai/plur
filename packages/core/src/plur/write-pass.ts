/**
 * The extensions around one save.
 *
 * A save gets its pass before it takes the store lock (loading extensions may
 * wait), asks about the finished row under the lock, right before it is
 * written, and reports the row once it is committed. A save that writes
 * several rows uses one pass, so its rows share one time allowance.
 */
import type { Plur } from '../index.js'
import { ExtensionRefusedError } from '../extensions/refused.js'
import { extensionActor, HOOK_TOTALS, type HookRunner } from '../extensions/runner.js'
import type { AfterWriteOperation, BeforeWriteOperation, ExtensionsResult, OutcomeEvent } from '../extensions/types.js'
import type { Engram } from '../schemas/engram.js'

/** What a save tells extensions about its caller. */
export interface WriteCaller { hints?: Record<string, unknown>; actor?: string; session_id?: string }

/** Which extension holds a saved draft, or undefined. */
export function heldBy(engram: object | null | undefined): string | undefined {
  const held = (engram as { structured_data?: { _held?: { by?: unknown } } } | null | undefined)?.structured_data?._held
  return typeof held?.by === 'string' ? held.by : undefined
}

/** The extension whose write through PLUR is in progress, if any. */
export function extensionWriter(plur: Plur): string | undefined {
  return (plur.constructor as typeof Plur)._extensionWriter.getStore()
}

/** A save as a draft `by` holds for review. */
export function heldDraft(row: Engram, by: string): Engram {
  const held = { ...row, commitment: 'draft', structured_data: { ...((row as { structured_data?: object }).structured_data ?? {}), _held: { by } } } as Engram
  delete (held as { locked_at?: unknown }).locked_at
  delete (held as { locked_reason?: unknown }).locked_reason
  return held
}

/** A change that only takes a memory away: no extension is asked about it. */
export function isRemoval(before: { status?: string } | null | undefined, after: { status?: string }): boolean {
  return after.status === 'retired' && before?.status !== 'retired'
}

/** What an update is called: releasing a draft or a candidate is a promotion. */
export function updateOperation(before: Engram | null | undefined, after: Engram): 'update' | 'promote' {
  if (!before) return 'update'
  const released = (before.commitment === 'draft' && after.commitment !== 'draft') || (before.status === 'candidate' && after.status === 'active')
  return released ? 'promote' : 'update'
}

export class WritePass {
  private leftMs = HOOK_TOTALS.writeMs
  /** What extensions returned for the last row asked about. */
  extensions: ExtensionsResult | undefined

  constructor(private readonly plur: Plur, private readonly runner: HookRunner, private readonly caller: WriteCaller) {}

  private begin(operation: AfterWriteOperation, totalMs?: number) {
    const { hints, actor, session_id } = this.caller
    const writer = extensionWriter(this.plur)
    return this.runner.begin({
      operation,
      actor: writer ? extensionActor(writer) : actor ?? this.plur._defaultActor,
      ...this.plur._claimedClient(),
      remoteOnly: this.plur._remoteOnly !== null,
      ...(hints ? { hints } : {}),
      ...(session_id ? { session: session_id } : {}),
      ...(totalMs !== undefined ? { totalMs } : {}),
    })
  }

  /**
   * Ask every `beforeWrite` hook about a row that is about to be stored.
   * Throws when one refuses. A held row comes back as a draft, marked with who
   * holds it; where a draft cannot stand in for the write (`hold: false`), a
   * hold refuses.
   */
  async ask(operation: BeforeWriteOperation, row: Engram, options?: { hold?: boolean }): Promise<Engram> {
    if ((this.plur.constructor as typeof Plur)._ownerReview.getStore()) return row
    const op = this.begin(operation, this.leftMs)
    const decision = await op.beforeWrite({ operation, engram: row, store: this.plur._storeName(row) })
    this.leftMs = Math.max(0, this.leftMs - op.spentMs)
    this.extensions = op.result()
    this.plur._recordExtensionActivity(op.takeActivity(), this.caller.session_id)
    if (decision.decision === 'allow') return row
    if (decision.decision === 'refuse') throw new ExtensionRefusedError(decision.extension, 'save', decision.reason)
    if (options?.hold === false) throw new ExtensionRefusedError(decision.extension, 'save', `extension "${decision.extension}" asked to hold it for review, which this kind of save cannot do: ${decision.reason}`)
    return heldDraft(row, decision.extension)
  }

  /** Tell the observers about a committed write. Nothing waits for them. */
  committed(operation: AfterWriteOperation, engram: Engram): void {
    if (this.extensions) this.plur._extensionResults.set(engram, this.extensions)
    const op = this.begin(operation)
    const store = this.plur._storeName(engram)
    this.observe(() => op.afterWrite({ operation, engram, store }), op)
  }

  /** Tell the observers that a rating arrived for something served. */
  outcome(event: OutcomeEvent): void {
    const op = this.begin('feedback')
    this.observe(() => op.outcome(event), op)
  }

  private observe(run: () => Promise<void>, op: ReturnType<HookRunner['begin']>): void {
    this.plur._afterStoreCommit(() => {
      const done: Promise<void> = run()
        .then(() => this.plur._recordExtensionActivity(op.takeActivity(), this.caller.session_id))
        .catch(() => {})
        .finally(() => { this.plur._observing.delete(done) })
      this.plur._observing.add(done)
    })
  }
}
