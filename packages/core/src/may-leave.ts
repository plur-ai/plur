/**
 * Whether a memory may go to a team server: the one rule, asked when a save is
 * queued and again, on the row as it is then, right before it is sent.
 */
import { hasRestrictedReaders, READERS_STAY_REASON } from './readers.js'
import { isStoredPrivate, STORED_PRIVATE_REASON } from './visibility.js'

export interface Leaving { visibility?: unknown; readers?: unknown; commitment?: unknown }
export interface Stays { why: 'readers' | 'private' | 'draft'; reason: string }

/** Why this memory stays on this machine, or null. `takesDrafts`: the server has a review queue for drafts. */
export function staysHere(row: Leaving | null | undefined, takesDrafts = true): Stays | null {
  if (hasRestrictedReaders(row)) return { why: 'readers', reason: READERS_STAY_REASON }
  if (isStoredPrivate(row)) return { why: 'private', reason: STORED_PRIVATE_REASON }
  if (!takesDrafts && row?.commitment === 'draft') return { why: 'draft', reason: 'it is a draft waiting for review, and its server does not take drafts' }
  return null
}

/** Give `row` the fields this rule reads as `now` has them. */
export function takeLeaving(row: Leaving, now: Leaving): void {
  for (const k of ['visibility', 'readers', 'commitment'] as const) {
    if (now[k] === undefined) delete row[k]
    else row[k] = now[k]
  }
}
