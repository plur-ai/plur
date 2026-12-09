import { plurCommand, type PlurCommandArg } from './shell.js'
import { PlurError } from './errors.js'

/**
 * Locked memories. A memory the owner locked (`commitment: locked`) is changed
 * only with the owner's confirmation: the engine methods that forget, retire,
 * supersede, move or reword a memory refuse one with a {@link LockedMemoryError}
 * unless the caller passes `ownerConfirmed: true`. A surface passes that only
 * after the owner check in owner-gate.ts; it is not an argument of any agent
 * tool and not part of a saved memory's context.
 */

/** Option of the engine methods that can change a locked memory. */
export interface OwnerConfirmedOption {
  /** The owner confirmed this change at their terminal (`confirmOwner`). Never taken from a tool's arguments. */
  ownerConfirmed?: boolean
}

/**
 * How the reason of a lock PLUR set by itself starts. Such a lock (the same
 * statement kept coming back in other scopes) is not the owner's decision, so
 * the memory stays changeable like any other.
 */
export const AUTO_LOCK_REASON_PREFIX = 'Auto-locked: cross-scope recurrence detected ('

/** True for a live memory the owner locked: not a pack's row, and not one PLUR locked by itself. */
export function isOwnerLocked(row: unknown): boolean {
  const e = row as { commitment?: unknown; status?: unknown; locked_reason?: unknown; pack?: unknown; _pack?: unknown } | null | undefined
  if (!e || e.commitment !== 'locked' || e.status === 'retired' || e.pack || e._pack) return false
  return !(typeof e.locked_reason === 'string' && e.locked_reason.startsWith(AUTO_LOCK_REASON_PREFIX))
}

/** The fields that say what a memory means and where it applies. */
const MEANING_FIELDS = ['statement', 'scope', 'commitment', 'locked_reason', 'rationale', 'contraindications', 'polarity'] as const

const same = (a: unknown, b: unknown): boolean => {
  const norm = (v: unknown) => (v === null || v === '' || (Array.isArray(v) && v.length === 0) ? undefined : v)
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b))
}

/**
 * The first thing `after` changes about what `before` says, where it applies
 * or whether it is in force; null when it changes only bookkeeping (a pin, a
 * rating, a counter, labels, a queue entry).
 */
export function meaningChange(before: object, after: object): string | null {
  const b = before as Record<string, any>
  const a = after as Record<string, any>
  if (a.status !== b.status && a.status !== 'active') return 'status'
  for (const f of MEANING_FIELDS) if (!same(b[f], a[f])) return f
  for (const f of ['valid_from', 'valid_until']) if (!same(b.temporal?.[f], a.temporal?.[f])) return f
  const had = new Set<string>(b.relations?.superseded_by ?? [])
  if ((a.relations?.superseded_by ?? []).some((id: string) => !had.has(id))) return 'superseded_by'
  return null
}

/** A change to a locked memory that the owner has not confirmed. Nothing was changed. */
export class LockedMemoryError extends PlurError {
  override readonly code = 'memory-locked' as const
  constructor(
    readonly id: string,
    /** What was asked, as it reads after the id: "forgetting it". */
    readonly change: string,
    /** The command the owner runs. */
    readonly command: string,
  ) {
    super('memory-locked', `${id} is locked, so ${change} needs the owner's confirmation. Nothing was changed. The owner runs this in a terminal: ${command}`)
    this.name = 'LockedMemoryError'
  }
}

/** A {@link LockedMemoryError} with the command for this store, or with `fallback` when a part has no exact quoting. */
export function lockedMemoryError(id: string, change: string, args: readonly PlurCommandArg[], store: string, fallback: string): LockedMemoryError {
  return new LockedMemoryError(id, change, plurCommand(args, { store }) ?? fallback)
}

/** The refusal of a forget, and of any change with no command of its own: forget it, then save the new version. */
export function lockedForgetError(id: string, change: string, store: string, scope?: string): LockedMemoryError {
  return lockedMemoryError(id, change,
    ['forget', id, ...(scope === undefined ? [] : ['--scope', scope === 'primary' ? scope : { scope }])], store, 'plur forget <id>')
}

/** Recognised by code, so an error thrown by another copy of core counts too. */
export function isLockedMemoryError(err: unknown): err is LockedMemoryError {
  return err instanceof Error && (err as { code?: unknown }).code === 'memory-locked'
}
