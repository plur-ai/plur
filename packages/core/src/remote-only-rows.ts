/**
 * The single predicate for "a save queued from a remote-only folder". Such a
 * row is the only local copy of that memory, kept only until it is delivered
 * or forgotten, so no sink derives a second local copy from it, whatever folder
 * the instance is bound to: not the local search index, not the embedder or its
 * cache, not local provenance, not history text.
 */
import type { Engram } from './schemas/engram.js'

export function isRemoteOnlyQueued(e: unknown): boolean {
  // Either marker field counts, so a half-stripped marker still keeps the row
  // out of every sink (well-formed or not).
  type Marker = { remote_only?: unknown; remote_only_folder?: unknown }
  const sd = (e as { structured_data?: { _outbox?: Marker; _queuedElsewhere?: { _outbox?: Marker } } } | null | undefined)?.structured_data
  const ob = sd?._outbox ?? sd?._queuedElsewhere?._outbox
  return !!ob && (ob.remote_only === true || ob.remote_only_folder !== undefined)
}

/** `rows` without the queued remote-only saves. */
export function withoutRemoteOnlyQueued<T extends Engram | Record<string, unknown>>(rows: T[]): T[] {
  return rows.some(isRemoteOnlyQueued) ? rows.filter(r => !isRemoteOnlyQueued(r)) : rows
}
