/**
 * Thin Plur facade for outbox operations, push claims, and git sync.
 *
 * Implementations live in focused modules:
 * - `outbox-claims.ts`: per-entry `O_EXCL` claim/takeover/release + id-map persistence
 * - `outbox-push.ts`: single-entry push + post-delivery reconciliation / cancel-to-retire
 * - `outbox-flush.ts`: batch selection, `routeFor`, retire pass, flush pass, inspection
 */
import * as fs from 'fs'
import { join } from 'path'
import { withLock } from '../file-lock.js'
import { dropForgottenQuotesLocked } from '../forgotten-quotes.js'
import type { Plur } from '../index.js'
import type { OwnerConfirmedOption } from '../locked.js'
import { logger } from '../logger.js'
import {
  claimOutboxEntry,
  isOutboxClaimHeld,
  outboxClaimPath,
  outboxClaimsProblem,
  outboxClaimUntil,
  readOutboxIdMap,
  releaseOutboxClaim,
  writeOutboxIdMap,
  type OutboxIdMap,
} from '../outbox-claims.js'
import {
  dismissRemovalEntry,
  flushOutboxClaimed,
  listOutboxEntries,
  pendingRemovalEntry,
  persistMissingOutboxKeys,
  type FlushOutboxResult,
  type OutboxListEntry,
  type PendingRemovalInfo,
} from '../outbox-flush.js'
import { NEEDS_ACTION_RETRY_MS, summarizeOutbox, type OutboxSummary } from '../outbox-health.js'
import { noteRows, queueRetireRemote, stillQueued, stillQueuedFor, type RowsSeen } from '../outbox-push.js'
import { outboxFileProblem, waitingRows } from '../outbox-store.js'
import { sameServer, type QueuedWrite, type WireEdges } from '../outbox-write.js'
import type { StoreEntry } from '../schemas/config.js'
import type { Engram } from '../schemas/engram.js'
import { urlGroupsForScope } from '../store-resolver.js'
import { DRAFT_CAPABILITY } from '../store/remote-store.js'
import { YamlPrimaryStore } from '../store/yaml-primary-store.js'
import { assertOwnRepository, isGitRepo } from '../sync-git.js'
import { repairOldSync } from '../sync-interrupted.js'
import { fetchHistory } from '../sync-join.js'
import { assertOwnRemoteType, getSyncStatus, sync as gitSync, syncRemote, type SyncRemoteType, type SyncResult, type SyncStatus } from '../sync.js'
import type { UploadLocalResult } from '../types.js'
import { isStoredPrivate } from '../visibility.js'
import { queuedOutboxKeys } from './helpers.js'

export { queueRetireRemote, stillQueued, stillQueuedFor }
export type { RowsSeen }

export interface OutboxMethods {
  remoteHealthStatePath(): string
  outboxIdMapPath(): string
  outboxClaimsDir(): string
  /** @internal */
  _outboxClaimPath(id: string): string
  /** @internal */
  _claimOutboxEntry(id: string, keyFor: () => string): { status: 'busy'; error?: string } | { status: 'claimed'; key: string }
  /** @internal */
  _outboxClaimHeld(held: { pid?: number; host?: string; until?: number; at?: number }, now: number): boolean
  /** @internal */
  _outboxClaimUntil(id: string, now: number): string | undefined
  /** @internal */
  _releaseOutboxClaim(id: string): void
  /** @internal */
  _readOutboxIdMap(): OutboxIdMap
  /** @internal */
  _writeOutboxIdMap(entries: OutboxIdMap): void

  sync(remote?: string, options?: { full?: boolean; remoteType?: SyncRemoteType; freshHistory?: boolean; removeNotes?: boolean; join?: boolean; progress?: boolean }): Promise<SyncResult>
  syncStatus(options?: { fetch?: boolean }): SyncStatus
  outboxCount(): Promise<number>
  listOutbox(): Promise<OutboxListEntry[]>
  outboxClaimsProblem(): string | undefined
  outboxFileProblem(): string | undefined
  queuedElsewhere(): Promise<Array<{ scope: string; count: number }>>
  /** @internal */
  _moveLegacyQueue(): Promise<void>
  outboxSummary(): Promise<OutboxSummary>
  /** @internal */
  _hasWritableStoreFor(scope: string): boolean
  /** @internal */
  _draftsKnownTaken(scope: string): boolean
  pendingRemoval(id: string): Promise<PendingRemovalInfo | null>
  dismissRemoval(id: string, options?: OwnerConfirmedOption): Promise<string[]>
  /** @internal */
  _writableStoreFor(scope: string): StoreEntry | undefined
  /** @internal */
  _needsActionRetryAt(ob: { last_attempt?: string }): number | undefined
  flushOutbox(options?: { timeoutMs?: number; force?: boolean; includePrivate?: boolean }): Promise<FlushOutboxResult>
  /** @internal */
  _runOutboxFlush(options: { timeoutMs?: number; force?: boolean; includePrivate?: boolean }, upload?: { ids: Set<string>; results: Map<string, UploadLocalResult> }): Promise<FlushOutboxResult>
  /** @internal */
  _unmarkQueuedPrivate(): Promise<void>
  /** @internal */
  _flushOutboxClaimed(claimed: Set<string>, budget: AbortSignal, force: boolean, startBudget: () => void, entryClaims: Set<string>, upload?: { ids: Set<string>; results: Map<string, UploadLocalResult> }): Promise<FlushOutboxResult>
  /** @internal */
  _engramsFileStamp(): string | undefined
  /** @internal */
  _outboxRowStillQueued(id: string, key: string, seen: RowsSeen): Promise<boolean>
  /** @internal */
  _wireSupersedes(engram: Engram, url: string, rows: readonly Engram[], opts?: { idMap?: OutboxIdMap; keepUnknown?: boolean; serverKnows?: string[] }): WireEdges
  /** @internal */
  _noteDelivered(id: string, serverId: string, url: string, shared: boolean): void
  /** @internal */
  _editQueuedWrite(id: string, key: string | undefined, edit: (write: QueuedWrite) => void): Promise<QueuedWrite | null>
  /** @internal */
  _markStoreChanged(scope: string, url: string): Promise<number>
  /** @internal */
  _persistMissingOutboxKeys(pending: Engram[], seen?: RowsSeen): Promise<Set<string>>
}

export const outboxMethods: OutboxMethods & ThisType<Plur> = {
  remoteHealthStatePath(): string {
    return join(this.paths.root, 'cache', 'remote-health.json')
  },

  outboxIdMapPath(): string {
    return join(this.paths.root, 'cache', 'outbox-id-map.json')
  },

  outboxClaimsDir(): string {
    return join(this.paths.root, 'cache', 'outbox-claims')
  },

  _outboxClaimPath(id: string): string {
    return outboxClaimPath(this.outboxClaimsDir(), id)
  },

  _claimOutboxEntry(id: string, keyFor: () => string): { status: 'busy'; error?: string } | { status: 'claimed'; key: string } {
    return claimOutboxEntry(this.outboxClaimsDir(), this._outboxClaimTokens, id, keyFor)
  },

  _outboxClaimHeld(held: { pid?: number; host?: string; until?: number; at?: number }, now: number): boolean {
    return isOutboxClaimHeld(held, now)
  },

  _outboxClaimUntil(id: string, now: number): string | undefined {
    return outboxClaimUntil(this.outboxClaimsDir(), id, now)
  },

  _releaseOutboxClaim(id: string): void {
    releaseOutboxClaim(this.outboxClaimsDir(), this._outboxClaimTokens, id)
  },

  _readOutboxIdMap(): OutboxIdMap {
    return readOutboxIdMap(this.outboxIdMapPath())
  },

  _writeOutboxIdMap(entries: OutboxIdMap): void {
    writeOutboxIdMap(this.outboxIdMapPath(), entries)
  },

  async sync(remote?: string, options?: { full?: boolean; remoteType?: SyncRemoteType; freshHistory?: boolean; removeNotes?: boolean; join?: boolean; progress?: boolean }): Promise<SyncResult> {
    this._assertWritable()
    this._remoteOnlyRefuseLocalStore('Syncing the store (run it outside the remote-only folder)')
    if (options?.remoteType === undefined) assertOwnRemoteType(this.paths.root, this.config.sync?.remote_type)
    const remoteType = options?.remoteType ?? this.config.sync?.remote_type ?? 'personal'
    const origin = options?.join ? syncRemote(this.paths.root) : null
    if (options?.join && !remote && !origin) throw new Error('plur sync --join needs the address of the remote to join.')
    if (options?.join && origin && remote && origin !== remote) throw new Error('This store already syncs with another remote. Nothing was changed.')
    const history = options?.join && remote && !origin ? await fetchHistory(this.paths.root, remote, options.progress === true) : null
    const locked = async () => await this._withStoreLock(this.paths.engrams, async () => {
      withLock(this.paths.tensions, () => withLock(this.paths.episodes, () => withLock(this.paths.candidates, () => {
        assertOwnRepository(this.paths.root)
        if (isGitRepo(this.paths.root)) repairOldSync(this.paths.root)
      })))
      await this._moveLegacyQueue()
      return withLock(this.paths.tensions, () =>
        withLock(this.paths.episodes, () =>
          withLock(this.paths.candidates, () => {
            const synced = gitSync(this.paths.root, remote, { remoteType, freshHistory: options?.freshHistory, removeNotes: options?.removeNotes, waiting: waitingRows(this.paths.engrams), join: history?.dir ?? options?.join })
            if (this._primaryStore.kind === 'yaml') {
              try { dropForgottenQuotesLocked(this.paths.root) } catch (err) { logger.warning(`[plur] sync: the contradiction records may still quote forgotten memories: ${(err as Error).message}`) }
            }
            return synced
          })))
    })
    let result: SyncResult
    try { result = await locked() } finally { if (history) fs.rmSync(history.dir, { recursive: true, force: true }) }
    this._primaryStore.invalidate()
    for (const store of this._secondaryStores.values()) store.invalidate()
    if (options?.full) await this.reindex()
    else await this._syncIndex()
    return result
  },

  syncStatus(options?: { fetch?: boolean }): SyncStatus {
    return getSyncStatus(this.paths.root, options)
  },

  async outboxCount(): Promise<number> {
    return (await this.listOutbox()).length
  },

  async listOutbox(): Promise<OutboxListEntry[]> {
    return listOutboxEntries(this)
  },

  outboxClaimsProblem(): string | undefined {
    return outboxClaimsProblem(this.outboxClaimsDir())
  },

  async outboxSummary(): Promise<OutboxSummary> {
    return summarizeOutbox(await this.listOutbox())
  },

  _hasWritableStoreFor(scope: string): boolean {
    return urlGroupsForScope(scope, this.config.stores ?? []).some(g => g.some(s => !s.readonly))
  },

  _writableStoreFor(scope: string): StoreEntry | undefined {
    return (this.config.stores ?? []).find(s => s.url && s.scope === scope && !s.readonly)
  },

  _draftsKnownTaken(scope: string): boolean {
    const s = this._writableStoreFor(scope)
    return !!s?.url && this._getRemoteDriver({ url: s.url, token: s.token, scope: s.scope }).knownCapability(DRAFT_CAPABILITY)
  },

  async pendingRemoval(id: string): Promise<PendingRemovalInfo | null> {
    return pendingRemovalEntry(this, id)
  },

  async dismissRemoval(id: string, options?: OwnerConfirmedOption): Promise<string[]> {
    return dismissRemovalEntry(this, id, options)
  },

  _needsActionRetryAt(ob: { last_attempt?: string }): number | undefined {
    const last = typeof ob.last_attempt === 'string' ? Date.parse(ob.last_attempt) : NaN
    return Number.isFinite(last) ? last + NEEDS_ACTION_RETRY_MS : undefined
  },

  async flushOutbox(options: { timeoutMs?: number; force?: boolean; includePrivate?: boolean } = {}): Promise<FlushOutboxResult> {
    return this._runOutboxFlush(options)
  },

  async _moveLegacyQueue(): Promise<void> {
    const store = this._queuedStore
    if (!store || this._readonly) return
    const rows = await store.load()
    if (store.hasLegacyQueue) await store.save(rows)
  },

  outboxFileProblem(): string | undefined {
    return this._queuedStore ? outboxFileProblem(this.paths.engrams) : undefined
  },

  async queuedElsewhere(): Promise<Array<{ scope: string; count: number }>> {
    const counts = new Map<string, number>()
    for (const e of await this._loadCached(this.paths.engrams)) {
      const markers = (e as any).structured_data?._queuedElsewhere as Record<string, { target_scope?: string }> | undefined
      for (const m of Object.values(markers ?? {})) counts.set(m.target_scope ?? e.scope, (counts.get(m.target_scope ?? e.scope) ?? 0) + 1)
    }
    return [...counts].map(([scope, count]) => ({ scope, count }))
  },

  async _unmarkQueuedPrivate(): Promise<void> {
    await this._withStoreLock(this.paths.engrams, async () => {
      const corpus = await this._primaryStore.load()
      const marked = corpus.filter(e => stillQueued(e) && isStoredPrivate(e))
      if (marked.length === 0) return
      for (const e of marked) delete (e as { visibility?: unknown }).visibility
      await this._updateEngrams(corpus, marked)
    })
  },

  async _runOutboxFlush(options: { timeoutMs?: number; force?: boolean; includePrivate?: boolean }, upload?: { ids: Set<string>; results: Map<string, UploadLocalResult> }): Promise<FlushOutboxResult> {
    this._assertWritable()
    const problem = this.outboxFileProblem()
    if (problem) throw new Error(`outbox.yaml cannot be read, so queued team writes were not sent: ${problem}`)
    if (options.includePrivate === true) await this._unmarkQueuedPrivate()
    const budget = new AbortController()
    let budgetTimer: NodeJS.Timeout | undefined
    const startBudget = () => {
      if (options.timeoutMs !== undefined && !budgetTimer) {
        budgetTimer = setTimeout(() => budget.abort(), Math.max(0, options.timeoutMs))
      }
    }
    const claimed = new Set<string>()
    const entryClaims = new Set<string>()
    try {
      return await this._flushOutboxClaimed(claimed, budget.signal, options.force === true, startBudget, entryClaims, upload)
    } finally {
      if (budgetTimer) clearTimeout(budgetTimer)
      for (const id of entryClaims) this._releaseOutboxClaim(id)
      for (const id of claimed) this._outboxInFlight.delete(id)
    }
  },

  async _flushOutboxClaimed(claimed: Set<string>, budget: AbortSignal, force: boolean, startBudget: () => void, entryClaims: Set<string>, upload?: { ids: Set<string>; results: Map<string, UploadLocalResult> }): Promise<FlushOutboxResult> {
    return flushOutboxClaimed(this, claimed, budget, force, startBudget, entryClaims, upload)
  },

  _engramsFileStamp(): string | undefined {
    if (this._queuedStore) return this._queuedStore.contentStamp()
    if (!(this._basePrimaryStore instanceof YamlPrimaryStore)) return undefined
    try {
      const st = fs.statSync(this._basePrimaryStore.location!, { bigint: true })
      return `${st.ino}:${st.size}:${st.mtimeNs}`
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : undefined
    }
  },

  async _outboxRowStillQueued(id: string, key: string, seen: RowsSeen): Promise<boolean> {
    try {
      const stamp = this._engramsFileStamp()
      if (stamp === undefined) {
        const row = (await this._loadTargeted([id])).find(e => e.id === id)
        if (row) seen.leaving.set(id, row)
        if (row) seen.writes = new Map([[id, (row as any).structured_data?._outbox as QueuedWrite]])
        return row !== undefined && queuedOutboxKeys([row]).get(id) === key
      }
      if (stamp !== seen.stamp) {
        seen.stamp = stamp
        noteRows(seen, await this._primaryStore.load())
      }
      return seen.keys.get(id) === key
    } catch (err) {
      logger.warning(`[plur:outbox] could not re-read ${id} before pushing it — left for the next flush: ${(err as Error).message}`)
      return false
    }
  },

  // A correction of our memory never replaces a memory the server already had from somebody else.
  _wireSupersedes(engram: Engram, url: string, rows: readonly Engram[], opts: { idMap?: OutboxIdMap; keepUnknown?: boolean; serverKnows?: string[] } = {}): WireEdges {
    const wanted = (engram as any).relations?.supersedes
    const targets: string[] = Array.isArray(wanted) ? wanted.filter((t: unknown): t is string => typeof t === 'string') : []
    const ids: string[] = []
    const dropped: string[] = []
    const kept: string[] = []
    if (targets.length === 0) return { ids, dropped, kept }
    const idMap = opts.idMap ?? this._readOutboxIdMap()
    for (const t of targets) {
      const known = idMap[t]
      if (known?.url !== undefined && sameServer(known.url, url)) {
        if (known.shared) dropped.push(t)
        else ids.push(known.server_id)
        continue
      }
      const row = rows.find(e => e.id === t && (e as any)._storeScope === undefined && !(e as any)._pack)
      if (row && stillQueued(row)) return { ids, dropped, kept, waits_for: t }
      if (opts.serverKnows?.includes(t) || (opts.keepUnknown ? !row || this._idSeenRemotely(t) : !row && this._idSeenRemotely(t))) {
        ids.push(t)
        kept.push(t)
      } else if (row) dropped.push(t)
      else return { ids, dropped, kept, waits_for: t }
    }
    return { ids, dropped, kept }
  },

  _noteDelivered(id: string, serverId: string, url: string, shared: boolean): void {
    this._writeOutboxIdMap({ ...this._readOutboxIdMap(), [id]: { server_id: serverId, url, ...(shared ? { shared: true as const } : {}), at: Date.now() } })
  },

  async _editQueuedWrite(id: string, key: string | undefined, edit: (write: QueuedWrite) => void): Promise<QueuedWrite | null> {
    return await this._withStoreLock(this.paths.engrams, async () => {
      const fresh = await this._loadTargeted([id])
      const row = fresh.find(e => e.id === id) as any
      if (!stillQueued(row) || row.structured_data._outbox.idempotency_key !== key) return null
      const write = structuredClone(row.structured_data._outbox) as QueuedWrite
      edit(write)
      row.structured_data = { ...row.structured_data, _outbox: write }
      await this._updateEngrams(fresh, [row])
      return structuredClone(write)
    }, { retryIfLost: true })
  },

  async _markStoreChanged(scope: string, url: string): Promise<number> {
    return await this._withStoreLock(this.paths.engrams, async () => {
      const corpus = await this._primaryStore.load()
      const stranded = corpus.filter(e => {
        const write = stillQueued(e) ? (e as any).structured_data._outbox as QueuedWrite : undefined
        return write?.target_scope === scope && !sameServer(write.target_url, url)
      })
      for (const e of stranded) (e as any).structured_data._outbox.store_changed = true
      await this._updateEngrams(corpus, stranded)
      return stranded.length
    })
  },

  async _persistMissingOutboxKeys(pending: Engram[], seen?: RowsSeen): Promise<Set<string>> {
    return persistMissingOutboxKeys(this, pending, seen)
  },
}
