/**
 * Shared types, typed structured_data accessors, and mutable flush state for
 * the outbox flush pipeline (split from outbox-flush.ts).
 */
import type { Plur } from '../index.js'
import type { OutboxState } from '../outbox-health.js'
import type { AdmittedWriteIdentity, RowsSeen } from '../outbox-push.js'
import type { QueuedWrite, Removal, withdrawUnheard } from '../outbox-write.js'
import type { FailureRecord } from '../remote-failure.js'
import type { StoreEntry } from '../schemas/config.js'
import type { Engram } from '../schemas/engram.js'
import { normalizeEndpointUrl } from '../store/remote-store.js'
import type { UploadLocalResult } from '../types.js'

export interface OutboxListEntry {
  id: string
  kind: 'push' | 'retire' | 'move'
  target_scope: string
  queued_at: string
  attempt_count: number
  last_error?: string
  last_status?: number
  last_attempt_at?: string
  host_cooldown_until?: string
  store_changed?: true
  age_days: number
  state: OutboxState
  reason?: string
  next_step?: string
  next_retry_at?: string
  leased_until?: string
}

export interface FlushOutboxResult {
  flushed: number
  failed: number
  deferred: number
  held: number
  skipped: number
  expired_warnings: string[]
}

export type PendingRemovalInfo = {
  scope: string
  server: string
  rows: Array<{ id: string; statement?: string }>
  moved?: true
}

export type OutboxInspectEntry = {
  target_scope?: string
  queued_at?: string
  attempt_count?: number
  last_error?: string
  last_attempt?: string
  last_token_fp?: string
  target_url?: string
} & FailureRecord

export interface OutboxDemotionMarker {
  from: string
  to: 'local'
  patterns: string
}

export interface OutboxStructuredData extends Record<string, unknown> {
  _outbox?: QueuedWrite
  _retireRemote?: Removal
  _demoted?: OutboxDemotionMarker
}

export type EngramWithOutbox = Engram & {
  structured_data?: OutboxStructuredData
}

export type OutboxChange = { key: string | undefined; apply: (w: QueuedWrite) => void }
export type RetireOutcome = { done: { ids: string[]; keys: string[] }; note: (r: Removal) => void }
export type UnheardRecord = Parameters<typeof withdrawUnheard>[1]
export type UploadBatch = { ids: Set<string>; results: Map<string, UploadLocalResult> }

export interface OutboxFlushState {
  readonly plur: Plur
  readonly claimed: Set<string>
  readonly budget: AbortSignal
  readonly force: boolean
  readonly entryClaims: Set<string>
  readonly upload?: UploadBatch
  flushed: number
  failed: number
  deferred: number
  held: number
  skipped: number
  metadataDirty: boolean
  idMapDirty: boolean
  now: Date
  engrams: Engram[]
  readonly rowsSeen: RowsSeen
  readonly cooldownSkippedHosts: Set<string>
  readonly rateLimited: Set<string>
  readonly expired_warnings: string[]
  readonly changes: Map<string, OutboxChange[]>
  readonly persistedIdMap: ReturnType<Plur['_readOutboxIdMap']>
  readonly localToServer: Map<string, string>
  readonly demotedIds: Set<string>
  readonly demotedKeys: Map<string, string | undefined>
  readonly leftToOthers: Set<string>
  readonly retireOutcome: Map<string, RetireOutcome>
  readonly pushedTo: Map<string, { url: string; scope: string }>
  readonly maybeTheirs: Set<string>
  readonly sentText: Map<string, string>
  readonly unheard: Map<string, UnheardRecord>
  readonly admittedWrites: Map<string, AdmittedWriteIdentity>
  marked: Set<string>
}

export function createFlushState(
  plur: Plur,
  claimed: Set<string>,
  budget: AbortSignal,
  force: boolean,
  entryClaims: Set<string>,
  upload?: UploadBatch,
): OutboxFlushState {
  return {
    plur,
    claimed,
    budget,
    force,
    entryClaims,
    upload,
    flushed: 0,
    failed: 0,
    deferred: 0,
    held: 0,
    skipped: 0,
    metadataDirty: false,
    idMapDirty: false,
    now: new Date(),
    engrams: [],
    rowsSeen: { stamp: plur._engramsFileStamp(), keys: new Map(), leaving: new Map() },
    cooldownSkippedHosts: new Set(),
    rateLimited: new Set(),
    expired_warnings: [],
    changes: new Map(),
    persistedIdMap: plur._readOutboxIdMap(),
    localToServer: new Map(),
    demotedIds: new Set(),
    demotedKeys: new Map(),
    leftToOthers: new Set(),
    retireOutcome: new Map(),
    pushedTo: new Map(),
    maybeTheirs: new Set(),
    sentText: new Map(),
    unheard: new Map(),
    admittedWrites: new Map(),
    marked: new Set(),
  }
}

export function outboxDataOf(e: Engram | undefined): OutboxStructuredData | undefined {
  return e?.structured_data as OutboxStructuredData | undefined
}

export function outboxEntryOf(e: Engram | undefined): QueuedWrite | undefined {
  return outboxDataOf(e)?._outbox
}

export function retireEntryOf(e: Engram | undefined): Removal | undefined {
  return outboxDataOf(e)?._retireRemote
}

export function replaceOutboxInPlace(ob: QueuedWrite, next: QueuedWrite): void {
  const rec = ob as unknown as Record<string, unknown>
  for (const k of Object.keys(rec)) delete rec[k]
  Object.assign(ob, next)
}

export function recordOutboxChange(state: OutboxFlushState, e: Engram, apply: (w: QueuedWrite) => void): void {
  const ob = outboxEntryOf(e)
  if (!ob) return
  state.changes.set(e.id, [...(state.changes.get(e.id) ?? []), { key: ob.idempotency_key, apply }])
  apply(ob)
}

export function credentialKey(s: StoreEntry): string {
  return `${normalizeEndpointUrl(s.url!)}\u0000${s.token ?? ''}`
}

export function supersedesTargets(e: Engram): string[] {
  const rel = e.relations?.supersedes
  return Array.isArray(rel) ? rel.filter((x): x is string => typeof x === 'string') : []
}

export function stripOutboxMarker(engram: Engram): Engram {
  const cleanEngram: EngramWithOutbox = { ...engram }
  const sd: OutboxStructuredData = { ...(outboxDataOf(cleanEngram) ?? {}) }
  delete sd._outbox
  if (Object.keys(sd).length === 0) delete cleanEngram.structured_data
  else cleanEngram.structured_data = sd
  return cleanEngram
}
