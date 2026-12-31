/**
 * A folder whose scope is locked (`lock_scope: true` in the folder map): every
 * save made there goes to the folder's scope, whatever scope the caller names.
 * One exception keeps a personal note personal: naming a personal scope while
 * the lock is a team scope is refused, because redirecting it would publish it.
 */
import { escapedPath, folderCommandOfferable } from './folder-ask.js'
import { PlurError } from './errors.js'
import { isLocalOnlyScope } from './scope-target.js'
import { isPersonalScope, isSharedScope } from './scope-util.js'
import { plurCommand } from './shell.js'
import type { StoreEntry } from './schemas/config.js'

export interface ScopeLock {
  /** The folder the lock was read for. */
  readonly folder: string
  readonly scope: string
}

export class ScopeLockedError extends PlurError {
  override readonly code = 'scope_locked' as const
  constructor(readonly lock: ScopeLock, readonly requested: string, why: string) {
    super('scope_locked', `${scopeLockLine(lock)} ${why}${unlockHint(lock.folder)}`)
    this.name = 'ScopeLockedError'
  }
}

/** What a lock means, in one sentence, for a session start or an error. */
export function scopeLockLine(lock: ScopeLock): string {
  return `This folder (${escapedPath(lock.folder)}) is locked to scope ${escapedPath(lock.scope)}: every memory saved here goes there.`
}

function unlockHint(folder: string): string {
  const cmd = folderCommandOfferable(folder) ? plurCommand(['folders', 'set', folder, '--no-lock-scope']) : null
  return ` Only the user can lift the lock, in a terminal: ${cmd ?? 'plur folders set <folder> --no-lock-scope'}`
}

/** Why a save that names `requested` is refused under `lock`, or null when it goes to the locked scope. */
export function scopeLockRefusal(lock: ScopeLock, requested: string | undefined | null, stores: readonly StoreEntry[]): ScopeLockedError | null {
  if (requested == null || requested === lock.scope || !isPersonalScope(requested)) return null
  if (!isSharedScope(lock.scope) || isLocalOnlyScope(lock.scope, stores)) return null
  return new ScopeLockedError(lock, requested,
    `${escapedPath(requested)} is a personal scope, so nothing was saved. Leave the scope out only if this memory may be shared with ${escapedPath(lock.scope)}.`)
}

/** A memory may be moved into a locked folder's scope, never to another one from there. */
export function scopeLockMoveRefusal(lock: ScopeLock, target: string): ScopeLockedError | null {
  return target === lock.scope ? null
    : new ScopeLockedError(lock, target, `Moving a memory to ${escapedPath(target)} from here is refused; nothing was changed.`)
}
