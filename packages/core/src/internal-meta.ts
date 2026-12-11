/**
 * Typed internal metadata carried on hydrated engram rows and inside
 * `engram.structured_data` (bookkeeping keys prefixed with `_`).
 *
 * Centralizes these shapes so core modules do not scatter `(e as any)` casts
 * when reading or mutating loader stamps or internal routing/outbox markers.
 */
import type { QueuedWrite, Removal } from './outbox-write.js'
import type { Engram } from './schemas/engram.js'

/** Recorded when a secret-scan guard demotes a shared-scope write to local private. */
export interface DemotionMarker {
  from: string
  to: 'local' | string
  patterns?: string | string[]
}

/** Recorded when a write awaits server-side review before becoming active. */
export interface AwaitsReviewMarker {
  scope: string
}

/** Recorded when a write-pass holds a mutation as draft pending owner approval. */
export interface HeldMarker {
  by?: string
}

/** Recorded when an engram was moved between scopes (on either source or destination row). */
export interface RescopedMarker {
  from_scope?: string
  to_scope?: string
  to_id?: string
  at: string
}

/** Recorded on a destination copy created by rescope to link back to the original row. */
export interface RescopedFromMarker {
  id: string
  scope: string
  at: string
}

/** Recorded when a write was queued in another store's outbox rather than the primary file. */
export interface QueuedElsewhereMarker {
  _outbox?: QueuedWrite
  target_scope?: string
  target_url?: string
  [key: string]: unknown
}

/**
 * Typed view of `engram.structured_data` including PLUR-internal bookkeeping keys.
 * Aligns with `OutboxStructuredData` in `outbox/types.ts`.
 */
export interface InternalStructuredData extends Record<string, unknown> {
  _outbox?: QueuedWrite
  _retireRemote?: Removal
  _demoted?: DemotionMarker
  _awaitsReview?: AwaitsReviewMarker
  _held?: HeldMarker
  _rescoped?: RescopedMarker
  _rescoped_from?: RescopedFromMarker
  _routed?: unknown
  _routeRefused?: unknown
  _scopeSource?: string
  _queuedElsewhere?: QueuedElsewhereMarker | Record<string, { target_scope?: string }>
  _expiry_extracted?: unknown
}

/**
 * Runtime-hydrated `Engram` carrying loader stamps (`_pack`, `_storeScope`,
 * `_fromRemoteStore`, `_originalId`), optional server mirror ID (`server_id`),
 * legacy `reference_count`, and typed `structured_data`.
 */
export type HydratedEngram = Engram & {
  structured_data?: InternalStructuredData
  /** Set by multi-store loader when the row was read from a secondary/remote store. */
  _storeScope?: string
  /** Set by pack loader when the row came from an installed pack. */
  _pack?: string
  /** Set by remote recall / server hydration. */
  _fromRemoteStore?: boolean
  /** Original pre-namespaced ID for pack or remote rows. */
  _originalId?: string
  /** Server-assigned ID when mirrored or uploaded to a remote server. */
  server_id?: string
  /** Legacy alias for `write_count` present on pre-v2 persisted rows. */
  reference_count?: number
  /** Optional server-provided relevance score attached during remote recall hydration. */
  score?: number
}

/** View an `Engram` as a `HydratedEngram` without an `any` cast. */
export function asHydrated(engram: Engram): HydratedEngram {
  return engram as HydratedEngram
}

/** Read typed `structured_data` from an engram (or `undefined` when absent). */
export function internalMetaOf(engram: Engram | undefined): InternalStructuredData | undefined {
  return engram?.structured_data as InternalStructuredData | undefined
}

/** Read a shallow copy of `structured_data` (empty object when absent) for immutable updates. */
export function cloneInternalMeta(engram: Engram | undefined): InternalStructuredData {
  return { ...(internalMetaOf(engram) ?? {}) }
}

/** Merge keys into `engram.structured_data` in place. */
export function patchInternalMeta(engram: Engram, patch: Partial<InternalStructuredData>): InternalStructuredData {
  const next: InternalStructuredData = { ...(internalMetaOf(engram) ?? {}), ...patch }
  engram.structured_data = next
  return next
}

/** Assign `structured_data` on an engram, clearing the field when empty or undefined. */
export function setInternalMeta(engram: Engram, next: InternalStructuredData | undefined): void {
  if (!next || Object.keys(next).length === 0) {
    delete engram.structured_data
  } else {
    engram.structured_data = next
  }
}

export function isFromRemoteStore(engram: Engram | undefined): boolean {
  return engram !== undefined && asHydrated(engram)._fromRemoteStore === true
}

export function isPackRow(engram: Engram | undefined): boolean {
  if (!engram) return false
  return Boolean(engram.pack || asHydrated(engram)._pack)
}

export function packNameOf(engram: Engram | undefined): string | undefined {
  if (!engram) return undefined
  return asHydrated(engram)._pack
}

export function storeScopeOf(engram: Engram | undefined): string | undefined {
  if (!engram) return undefined
  return asHydrated(engram)._storeScope
}

export function originalIdOf(engram: Engram | undefined): string | undefined {
  if (!engram) return undefined
  return asHydrated(engram)._originalId
}

export function serverIdOf(engram: Engram | undefined): string | undefined {
  if (!engram) return undefined
  return asHydrated(engram).server_id
}

export function writeCountOf(engram: Engram): number {
  const h = asHydrated(engram)
  return engram.write_count ?? h.reference_count ?? Math.max(1, engram.sources?.length ?? 1)
}
