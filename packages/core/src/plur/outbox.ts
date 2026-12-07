import { assertOwnRepository, isGitRepo } from '../sync-git.js'
import { repairOldSync } from '../sync-interrupted.js'
import { makeStoreDir, newFileMode } from '../store-access.js'
import { plurCommand } from '../shell.js'
import { editMoves, hasWithdrawnMove, interruptedMoves, readMoves } from '../move-record.js'
import { staysHere, takeLeaving, type Leaving } from '../may-leave.js'
import { dropForgottenQuotesLocked } from '../forgotten-quotes.js'
import type { OwnerConfirmedOption } from '../locked.js'
import { randomUUID } from 'crypto'
import * as fs from 'fs'
import { hostname } from 'os'
import { basename, dirname, join } from 'path'
import { Plur } from '../index.js'
import { logger } from '../logger.js'
import { classifyOutboxFailure, credentialChanged, NEEDS_ACTION_RETRY_MS, OUTBOX_CLAIM_ERROR_PREFIX, recordedFailureKind, summarizeOutbox, type OutboxState, type OutboxSummary } from '../outbox-health.js'
import { orderBySupersedes } from '../outbox-order.js'
import { outboxFileProblem, waitingRows } from '../outbox-store.js'
import {
  addressCorrected, correctAlso, correctsDelivered, freezeBody, frozenBody, hasOpenSends, holdsMarkedRow, markSend, openSends, recordAttempt, removalIds,
  reviseWrite, sameServer, sameServerCorrected, sendsSameBody, settleRemoval, textHash, unmarkSend, withdrawHeld, withdrawUnheard, withoutContent,
  type QueuedWrite, type Removal, type WireEdges,
} from '../outbox-write.js'
import { classifyRemoteFailure, FAILURE_POLICY, mayHaveStored, perWriteBackoffMs, recordFailure, type FailureRecord } from '../remote-failure.js'
import { isRemoteOnlyQueued } from '../remote-only-rows.js'
import { READERS_STAY_REASON } from '../readers.js'
import { isStoredPrivate, STORED_PRIVATE_REASON } from '../visibility.js'
import {
    isHostInCooldown, recordWriteOutcome,
    tokenHealthKey
} from '../remote-recall.js'
import type { StoreEntry } from '../schemas/config.js'
import type { Engram } from '../schemas/engram.js'
import { resolveScopeTarget, urlGroupsForScope } from '../store-resolver.js'
import { DRAFT_CAPABILITY, normalizeEndpointUrl, safeOrigin } from '../store/remote-store.js'
import { YamlPrimaryStore } from '../store/yaml-primary-store.js'
import { computeContentHash } from '../content-hash.js'
import { withLock } from '../file-lock.js'
import { fetchHistory } from '../sync-join.js'
import { assertOwnRemoteType, getSyncStatus, sync as gitSync, syncRemote, type SyncRemoteType, type SyncResult, type SyncStatus } from '../sync.js'
import type { UploadLocalResult } from '../types.js'
import { OUTBOX_CLAIM_LEASE_MS, OUTBOX_CLAIM_MAX_AGE_MS, OUTBOX_ID_MAP_MAX, OUTBOX_TAKEOVER_MAX_DEPTH, outboxClaimTag, pidAlive, queuedOutboxKeys } from './helpers.js'

/** The newest read of the queued rows, with the stamp of the files it came from. */
export interface RowsSeen {
  stamp: string | undefined
  keys: Map<string, string | undefined>
  /** What decides whether each row may leave (`staysHere`). */
  leaving: Map<string, Leaving>
  /** The delivery state each queued row has now. */
  writes?: Map<string, QueuedWrite>
}

function noteRows(seen: RowsSeen, rows: Engram[]): void {
  seen.keys = queuedOutboxKeys(rows)
  seen.leaving = new Map(rows.map(e => [e.id, e]))
  seen.writes = new Map(rows.filter(e => seen.keys.has(e.id)).map(e => [e.id, (e as any).structured_data._outbox as QueuedWrite]))
}

export interface OutboxMethods {
  /** Where breaker/cooldown/unsupported state persists across processes.
   *  Inside the store root so tests and PLUR_PATH overrides isolate it. */
  remoteHealthStatePath(): string

  /**
   * Where local→server id mappings survive between outbox flushes, so a correction pushed after its target's flush
   * (whose local row was spliced out) can still resolve its supersedes edge.
   * Derived state, not truth: losing it costs at most an edge, never an engram, so all access is best-effort.
   */
  outboxIdMapPath(): string

  /**
   * Per-entry push claims: the one duplicate-push guard. A
   * claim is a small file created with O_EXCL, so two writers — two flushes,
   * or a flush and learn()'s background push, in one process or several —
   * cannot both push an entry at once. It is released once the push's outcome
   * is recorded (or the flush ends); a claim left by a process that died is
   * taken over (see `_claimOutboxEntry`), and the write is simply retried with
   * the key already on its outbox row. A claim guards the row,
   * not a snapshot: whoever takes it re-reads the row before pushing.
   */
  outboxClaimsDir(): string

  /** @internal */
  _outboxClaimPath(id: string): string

  /**
   * Take the claim on an outbox entry (`busy` if a live writer holds it; lapsed claims are taken over). Every
   * decision is made by O_EXCL, never read-compare-rename:
   * - Free: publish a fully written claim with `link(2)`.
   * - Lapsed: one racer creates `<claim>.takeover-<tag>`, re-reads, renames a fresh claim over it, removes the
   *   marker. A dead marker is stepped past at once (`…-<tag>-<tag>`) but removed only after the stale claim
   *   changed hands, so two racers never win at two levels. Cleanup after the decision never changes it.
   * Fails CLOSED and never throws: an unrecordable claim is `busy` with the error, never `claimed`, because an
   * unrecorded claim would let two processes push the same engram.
   */
  /** @internal */
  _claimOutboxEntry(id: string, keyFor: () => string): { status: 'busy'; error?: string } | { status: 'claimed'; key: string }

  /**
   * Is this claim still held by a live writer?
   * - Owner on this host: held while its process lives, however long the push runs (not bounded by the lease, so a
   *   slow server cannot cause a re-push), up to {@link OUTBOX_CLAIM_MAX_AGE_MS} against pid reuse.
   * - Owner on another host: the lease decides. A timestamp implausibly far ahead is clock skew, not liveness.
   */
  /** @internal */
  _outboxClaimHeld(held: { pid?: number; host?: string; until?: number; at?: number }, now: number): boolean

  /**
   * When the live claim on `id` lapses, as an ISO time; undefined when there is
   * no live claim. Read from the claim file alone and judged by
   * the same rule as `_claimOutboxEntry`. Advisory: nothing is held back by it.
   */
  /** @internal */
  _outboxClaimUntil(id: string, now: number): string | undefined

  /**
   * Release a claim this process holds. Never throws.
   *
   * Also clears takeover markers left by a racer that died after its rename
   * but before its cleanup. Only markers guarding a claim that is no longer in
   * place (their tag differs from the current claim's) are removed: a racer
   * that re-creates one then fails its re-read, so this cannot make a second
   * winner.
   */
  /** @internal */
  _releaseOutboxClaim(id: string): void

  /** Read the persisted local→server map. Never throws; `{}` on any problem. */
  /** @internal */
  _readOutboxIdMap(): Record<string, { server_id: string; url: string; at: number; shared?: true }>

  /**
   * Persist local→server mappings recorded during a flush. Never throws.
   *
   * Bounded at {@link OUTBOX_ID_MAP_MAX} entries, oldest dropped first: this
   * grows by one row per remote write forever otherwise, and an unbounded
   * cache file in the store root is its own defect. Dropping the oldest is
   * safe because the edges that need it are queued corrections, which are
   * resolved within a flush or two of the target.
   */
  /** @internal */
  _writeOutboxIdMap(entries: Record<string, { server_id: string; url: string; at: number; shared?: true }>): void

  /**
   * Sync engrams to git AND refresh the derived index from YAML.
   *
   * Behavior:
   *   - default: git push/pull + incremental syncFromYaml on the active index
   *   - { full: true }: git push/pull + drop-and-rebuild the index from YAML
   *
   * The `--full` mode is the recovery path for "the index is wrong" — it
   * deletes every row in the derived index and replays YAML. YAML is never
   * touched in either mode.
   */
  sync(remote?: string, options?: { full?: boolean; remoteType?: SyncRemoteType; freshHistory?: boolean; removeNotes?: boolean; join?: boolean; progress?: boolean }): Promise<SyncResult>

  /** Get git sync status without making changes. */
  syncStatus(options?: { fetch?: boolean }): SyncStatus

  /** Count engrams pending remote sync (outbox entries). Must mirror
   *  flushOutbox()'s filter exactly: a retired engram still carrying `_outbox`
   *  (direct YAML edit, older client) is skipped by the flush forever, so
   *  counting it would report a permanent phantom "pending". */
  outboxCount(): Promise<number>

  /**
   * The outbox (this machine's `outbox.yaml`) as inspectable entries.
   * `target_url` is DELIBERATELY not returned: it identifies a credentialed endpoint and these entries reach agent
   * context and CLI output; `target_scope` answers "which store is behind?".
   */
  listOutbox(): Promise<Array<{
    id: string
    /** `push`: a write waiting to reach its store (`_outbox`). `retire`: a
     *  queued DELETE of a copy the remote accepted after a forget/rescope
     *  cancelled its delivery (`_retireRemote`), listed so a
     *  stuck retirement is visible, not reported as an empty outbox.
     *  `move`: a move to a team scope that was interrupted. */
    kind: 'push' | 'retire' | 'move'
    target_scope: string
    queued_at: string
    attempt_count: number
    last_error?: string
    /** HTTP status of the last failed push, when the remote gave one. */
    last_status?: number
    /** When it was last sent; absent before the first attempt. */
    last_attempt_at?: string
    /** Set while its host is in cool-down: a flush skips the entry until then. */
    host_cooldown_until?: string
    /** Its scope was handed to another server; it is not sent there. */
    store_changed?: true
    age_days: number
    /**
     * `retrying` — the next flush may succeed; `needs_action` — it
     * cannot (a refused key, scope or content, or no writable store).
     */
    state: OutboxState
    /** One line, `needs_action` only: why retrying will not help. */
    reason?: string
    /** One line, `needs_action` only: what would. */
    next_step?: string
    /** `needs_action` only: the earliest time an automatic flush retries it. */
    next_retry_at?: string
    /** Advisory: set while a writer holds the entry's live
     *  per-entry claim — any process's, THIS instance's own in-progress flush
     *  or learn() push included: the row is not stuck, it is being delivered,
     *  until this time. Read from the claim file alone. Only the expiry is
     *  reported — the holder names a process. */
    leased_until?: string
  }>>

  /**
   * Why the push-claims folder cannot be written, or undefined when it can.
   * A claim that cannot be recorded holds every queued
   * write on this machine, so doctor reports it. Creates the folder when
   * missing (it is PLUR's own cache), and writes nothing else.
   */
  outboxClaimsProblem(): string | undefined

  /** Why outbox.yaml cannot be read, or undefined. Its queued writes are then neither listed nor sent. */
  outboxFileProblem(): string | undefined

  /**
   * Team writes found in a synced engrams.yaml that an older version queued on
   * another machine, per scope. They are not this machine's to send.
   */
  queuedElsewhere(): Promise<Array<{ scope: string; count: number }>>

  /** Move a queue an older version left in engrams.yaml into outbox.yaml. Call under the store lock. */
  /** @internal */
  _moveLegacyQueue(): Promise<void>

  /** Counts by state plus one line per needs_action scope. */
  outboxSummary(): Promise<OutboxSummary>

  /** A url store accepting writes for exactly this scope — the flush's own lookup. */
  /** @internal */
  _hasWritableStoreFor(scope: string): boolean

  /** Is the scope's server known, without asking it, to take drafts? */
  /** @internal */
  _draftsKnownTaken(scope: string): boolean

  /**
   * A removal that waits for the owner: the server has rows with the withdrawn
   * text and does not say whose they are. With their text as the server has it. Reads only.
   */
  pendingRemoval(id: string): Promise<{ scope: string; server: string; rows: Array<{ id: string; statement?: string }>; moved?: true } | null>

  /**
   * The owner says those rows are not theirs, or (`moved`: the copy of an interrupted
   * move whose source is gone) that the copy stays: the entry is dropped here and
   * recorded in history. Nothing is sent. Only with `ownerConfirmed`, which the CLI sets after asking.
   */
  dismissRemoval(id: string, options?: OwnerConfirmedOption): Promise<string[]>

  /** The store entry the flush would push this scope's writes to. */
  /** @internal */
  _writableStoreFor(scope: string): StoreEntry | undefined

  /**
   * When an automatic flush may next dial a `needs_action` entry:
   * one attempt per NEEDS_ACTION_RETRY_MS, counted from the last attempt.
   * An entry with no readable last attempt is due now.
   */
  /** @internal */
  _needsActionRetryAt(ob: { last_attempt?: string }): number | undefined

  /**
   * Flush the outbox — retry pushing pending engrams to their remote stores (runs on session_start and plur_sync).
   * Success removes the local copy; failure updates attempt metadata; after 7 days a warning is reported.
   *
   * - `timeoutMs` bounds only the network part; undelivered entries count in `deferred`, stay queued, and are not a
   *   strike against the host. The merge-back afterwards always runs to completion.
   * - Retries are safe by the idempotency key: a UUID persisted on the row BEFORE the first POST and sent every
   *   time (docs/remote-store-contract.md). Each entry is claimed before push; claims are released when the flush ends.
   * - `skipped`: host circuit breaker open. `held`: `needs_action` entries (see remote-failure.ts) retried at
   *   most once per NEEDS_ACTION_RETRY_MS unless `force: true`. Nothing is dropped or rescoped for `needs_action`.
   * - A queued row whose stored visibility is `private` is never pushed: it is reported in `expired_warnings`,
   *   counted in `failed`, and left queued and unchanged. `includePrivate: true` is the caller's explicit choice
   *   to send those rows on this call: their private mark is removed first, then they are flushed like any other.
   */
  flushOutbox(options?: { timeoutMs?: number; force?: boolean; includePrivate?: boolean }): Promise<{ flushed: number; failed: number; deferred: number; held: number; skipped: number; expired_warnings: string[] }>

  /** @internal */
  _runOutboxFlush(options: { timeoutMs?: number; force?: boolean; includePrivate?: boolean }, upload?: { ids: Set<string>; results: Map<string, UploadLocalResult> }): Promise<{ flushed: number; failed: number; deferred: number; held: number; skipped: number; expired_warnings: string[] }>

  /**
   * Remove the private mark from every row still queued for a store — the
   * step `flushOutbox({ includePrivate: true })` takes before flushing.
   */
  /** @internal */
  _unmarkQueuedPrivate(): Promise<void>

  /** @internal */
  _flushOutboxClaimed(claimed: Set<string>, budget: AbortSignal, force: boolean, startBudget: () => void, entryClaims: Set<string>, upload?: { ids: Set<string>; results: Map<string, UploadLocalResult> }): Promise<{ flushed: number; failed: number; deferred: number; held: number; skipped: number; expired_warnings: string[] }>

  /**
   * Identity of the YAML store file's current contents (inode, size, mtime in
   * ns): any write changes it. `undefined` when the primary store is not the
   * default YAML file, or it cannot be stat'ed — the caller then reads.
   */
  /** @internal */
  _engramsFileStamp(): string | undefined

  /**
   * Is this outbox row still queued, under this key, in the store as it is NOW? False if gone, retired, requeued
   * under another key, or the store cannot be read (skipping costs a flush; pushing blind can duplicate).
   * `seen` caches the newest read with its file stamp; an unchanged stamp skips reloading. Embedder-supplied stores
   * have no stamp and are read every time.
   */
  /** @internal */
  _outboxRowStillQueued(id: string, key: string, seen: RowsSeen): Promise<boolean>

  /**
   * A write's supersedes edges as ids on the server at `url`: mapped ones,
   * `dropped` ones (the target lives only here), or the target it `waits_for`.
   * `keepUnknown` passes an id this machine does not hold through, as the caller
   * gave it; `serverKnows` are the ids passed through when the write was saved.
   */
  /** @internal */
  _wireSupersedes(engram: Engram, url: string, rows: readonly Engram[], opts?: { idMap?: Record<string, { server_id: string; url: string; at: number; shared?: true }>; keepUnknown?: boolean; serverKnows?: string[] }): WireEdges

  /** Remember the server's id for a write just delivered, for the corrections that name it. `shared`: it named a memory it already had. */
  /** @internal */
  _noteDelivered(id: string, serverId: string, url: string, shared: boolean): void

  /** Change a queued write's entry on disk, under the lock, while it is still queued under `key`. Null: another writer changed it. */
  /** @internal */
  _editQueuedWrite(id: string, key: string | undefined, edit: (write: QueuedWrite) => void): Promise<QueuedWrite | null>

  /** Before `scope` is handed to the server at `url`: mark what is queued for another server, and count it. */
  /** @internal */
  _markStoreChanged(scope: string, url: string): Promise<number>

  /**
   * Mint and persist an idempotency key for every pending outbox row that has
   * none (rows queued by clients that predate keys), BEFORE any is posted.
   * Under the store lock; a row another writer keyed in the
   * meantime keeps that key. Updates `pending` in place. Never throws: a row
   * whose key could not be saved stays keyless and is not posted this flush.
   */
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
    return join(this.outboxClaimsDir(), `${id.replace(/[^\w.-]/g, '_')}.json`)
  },

  _claimOutboxEntry(id: string, keyFor: () => string): { status: 'busy'; error?: string } | { status: 'claimed'; key: string } {
    const path = this._outboxClaimPath(id)
    const readRaw = (at: string): string | undefined => {
      try { return fs.readFileSync(at, 'utf8') } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw err
      }
    }
    /** Cleanup after the outcome is decided: it never changes the outcome. */
    const removeQuietly = (at: string): void => {
      try { fs.rmSync(at, { force: true }) } catch (err) {
        logger.warning(`[plur:outbox] could not remove ${at}: ${(err as Error).message}`)
      }
    }
    const heldBy = (raw: string, file: string): boolean => {
      let held: { pid?: number; host?: string; until?: number; at?: number }
      try { held = JSON.parse(raw) } catch {
        // Empty or half-written: without hard links a claim
        // is created and then written, two steps, so a racer can read it in
        // between. Unreadable counts as live while it is younger than the
        // lease, and as lapsed after (its writer died mid-write).
        try { return Date.now() - fs.statSync(file).mtimeMs < OUTBOX_CLAIM_LEASE_MS } catch { return false }
      }
      return this._outboxClaimHeld(held ?? {}, Date.now())
    }
    /** Create `target` holding `body` only if nothing is there (O_EXCL). */
    const publishExclusive = (target: string, body: string): boolean => {
      const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`
      try {
        // Inside the try: a temp file written part-way (disk full) is
        // removed too.
        fs.writeFileSync(tmp, body, { mode: newFileMode(tmp) })
        fs.linkSync(tmp, target)
        return true
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'EEXIST') return false
        // A filesystem without hard links: O_EXCL on open instead.
        if (code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS') {
          try { fs.writeFileSync(target, body, { flag: 'wx', mode: newFileMode(target) }); return true } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false
            throw e
          }
        }
        throw err
      } finally {
        removeQuietly(tmp)
      }
    }
    try {
      makeStoreDir(this.outboxClaimsDir())
      const stale = readRaw(path)
      if (stale !== undefined && heldBy(stale, path)) return { status: 'busy' }
      const key = keyFor()
      const token = randomUUID()
      const at = Date.now()
      const owner = { token, pid: process.pid, host: hostname(), at, until: at + OUTBOX_CLAIM_LEASE_MS }
      const body = JSON.stringify({ key, ...owner })
      if (stale === undefined) {
        if (!publishExclusive(path, body)) return { status: 'busy' } // someone else got it first
        this._outboxClaimTokens.set(id, token)
        return { status: 'claimed', key }
      }

      // Takeover: win the marker for this exact stale claim.
      const passed: string[] = []
      let marker = `${path}.takeover-${outboxClaimTag(stale)}`
      let won = false
      for (let depth = 0; depth < OUTBOX_TAKEOVER_MAX_DEPTH; depth++) {
        if (publishExclusive(marker, JSON.stringify(owner))) { won = true; break }
        const m = readRaw(marker)
        // Gone means its holder finished: the claim has changed hands.
        if (m === undefined || heldBy(m, marker)) return { status: 'busy' }
        passed.push(marker)
        marker = `${marker}-${outboxClaimTag(m)}`
      }
      if (!won) return { status: 'busy' }
      let changedHands = false
      try {
        // Under the marker: is it still the claim we judged stale?
        if (readRaw(path) !== stale) { changedHands = true; return { status: 'busy' } }
        const tmp = `${path}.${process.pid}.${token}.tmp`
        try {
          fs.writeFileSync(tmp, body, { mode: newFileMode(tmp) })
          fs.renameSync(tmp, path)
        } catch (err) {
          // Not renamed: the stale claim is still in place. Remove the temp file.
          removeQuietly(tmp)
          throw err
        }
        changedHands = true
        this._outboxClaimTokens.set(id, token)
        return { status: 'claimed', key }
      } finally {
        // Best effort: the claim is already decided. A marker
        // that cannot be removed now is dead once we exit, and is judged and
        // replaced by the same liveness rule as any dead marker.
        removeQuietly(marker)
        // The dead markers we walked past are cleared only once the stale
        // claim they guard is gone. Before that, clearing one would let a
        // second racer win a level we already passed.
        if (changedHands) for (const p of passed) removeQuietly(p)
      }
    } catch (err) {
      const error = (err as Error).message
      logger.warning(`[plur:outbox] could not record a push claim for ${id}: ${error}. Not pushed now; it stays queued for the next flush.`)
      return { status: 'busy', error }
    }
  },

  _outboxClaimHeld(held: { pid?: number; host?: string; until?: number; at?: number }, now: number): boolean {
    if (held.host === hostname()) {
      if (typeof held.pid !== 'number' || !pidAlive(held.pid)) return false
      const at = typeof held.at === 'number'
        ? held.at
        : typeof held.until === 'number' ? held.until - OUTBOX_CLAIM_LEASE_MS : undefined
      if (at === undefined) return false
      const age = now - at
      return age >= -OUTBOX_CLAIM_LEASE_MS && age < OUTBOX_CLAIM_MAX_AGE_MS
    }
    return typeof held.until === 'number' && held.until > now
      && held.until - now <= 2 * OUTBOX_CLAIM_LEASE_MS
  },

  _outboxClaimUntil(id: string, now: number): string | undefined {
    try {
      const held = JSON.parse(fs.readFileSync(this._outboxClaimPath(id), 'utf8')) as { pid?: number; host?: string; until?: number; at?: number }
      if (!this._outboxClaimHeld(held, now) || typeof held.until !== 'number') return undefined
      return new Date(held.until).toISOString()
    } catch { return undefined }
  },

  _releaseOutboxClaim(id: string): void {
    const path = this._outboxClaimPath(id)
    const token = this._outboxClaimTokens.get(id)
    this._outboxClaimTokens.delete(id)
    try {
      const held = JSON.parse(fs.readFileSync(path, 'utf8')) as { pid?: number; host?: string; token?: string }
      // Only the writer that took this claim releases it: its token, not just
      // its pid. Two Plur instances in one process share a pid; one that never
      // took the claim holds no token and must not remove the other's.
      if (token !== undefined && held.token === token && held.pid === process.pid && held.host === hostname()) {
        fs.rmSync(path, { force: true })
      }
    } catch { /* already gone */ }
    try {
      let current: string | undefined
      try { current = outboxClaimTag(fs.readFileSync(path, 'utf8')) } catch { /* no claim now */ }
      const prefix = `${basename(path)}.takeover-`
      for (const f of fs.readdirSync(this.outboxClaimsDir())) {
        if (!f.startsWith(prefix) || f.endsWith('.tmp')) continue
        if (f.slice(prefix.length).split('-')[0] !== current) fs.rmSync(join(this.outboxClaimsDir(), f), { force: true })
      }
    } catch { /* best effort */ }
  },

  _readOutboxIdMap(): Record<string, { server_id: string; url: string; at: number; shared?: true }> {
    try {
      const raw = JSON.parse(fs.readFileSync(this.outboxIdMapPath(), 'utf8')) as unknown
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw as Record<string, { server_id: string; url: string; at: number; shared?: true }>
      }
    } catch { /* absent or corrupt — a cache miss, not an error */ }
    return {}
  },

  _writeOutboxIdMap(entries: Record<string, { server_id: string; url: string; at: number; shared?: true }>): void {
    try {
      const ids = Object.keys(entries)
      if (ids.length > OUTBOX_ID_MAP_MAX) {
        const keep = ids
          .sort((a, b) => (entries[b].at ?? 0) - (entries[a].at ?? 0))
          .slice(0, OUTBOX_ID_MAP_MAX)
        const trimmed: typeof entries = {}
        for (const id of keep) trimmed[id] = entries[id]
        entries = trimmed
      }
      makeStoreDir(dirname(this.outboxIdMapPath()))
      fs.writeFileSync(this.outboxIdMapPath(), JSON.stringify(entries), { encoding: 'utf8', mode: newFileMode(this.outboxIdMapPath()) })
    } catch { /* derived state — a failed write must never fail a flush */ }
  },

  async sync(remote?: string, options?: { full?: boolean; remoteType?: SyncRemoteType; freshHistory?: boolean; removeNotes?: boolean; join?: boolean; progress?: boolean }): Promise<SyncResult> {
    this._assertWritable()
    this._remoteOnlyRefuseLocalStore('Syncing the store (run it outside the remote-only folder)')
    // Explicit option > config.sync.remote_type > 'personal' (mirror
    // everything; `shared` is an explicit opt-in that filters the push set to
    // shared-scope, non-private engrams).
    if (options?.remoteType === undefined) assertOwnRemoteType(this.paths.root, this.config.sync?.remote_type)
    const remoteType = options?.remoteType ?? this.config.sync?.remote_type ?? 'personal'
    // Git sync REPLACES engrams.yaml, so it must hold the store lock: otherwise a writer holding a stale corpus can
    // save over a pulled engram with an unchanged count, the shrink guard passes, and the next sync pushes the
    // deletion. Held across network calls deliberately (a delay beats a lost engram); gitSync takes no lock itself.
    // CALLER CONTRACT: do NOT call `sync()` from inside `_withStoreLock` — the in-process lock is not reentrant and
    // has no timeout, so nesting hangs.
    // security audit 2026-11-06: the pull rewrites the sibling stores too, so their own locks are held (fixed order, no deadlock)
    // A join fetches the remote's whole history first, outside the locks: it can take minutes.
    const origin = options?.join ? syncRemote(this.paths.root) : null
    if (options?.join && !remote && !origin) throw new Error('plur sync --join needs the address of the remote to join.')
    if (options?.join && origin && remote && origin !== remote) throw new Error('This store already syncs with another remote. Nothing was changed.')
    const history = options?.join && remote && !origin ? await fetchHistory(this.paths.root, remote, options.progress === true) : null
    const locked = async () => await this._withStoreLock(this.paths.engrams, async () => {
      // An older sync can have left conflict markers: repaired before the store is read.
      withLock(this.paths.tensions, () => withLock(this.paths.episodes, () => withLock(this.paths.candidates, () => {
        assertOwnRepository(this.paths.root)
        if (isGitRepo(this.paths.root)) repairOldSync(this.paths.root)
      })))
      // What is still queued in engrams.yaml leaves it before it is committed.
      await this._moveLegacyQueue()
      return withLock(this.paths.tensions, () =>
        withLock(this.paths.episodes, () =>
          withLock(this.paths.candidates, () => {
            const synced = gitSync(this.paths.root, remote, { remoteType, freshHistory: options?.freshHistory, removeNotes: options?.removeNotes, waiting: waitingRows(this.paths.engrams), join: history?.dir ?? options?.join })
            // Another machine's records can quote what was forgotten here.
            if (this._primaryStore.kind === 'yaml') {
              try { dropForgottenQuotesLocked(this.paths.root) } catch (err) { logger.warning(`[plur] sync: the contradiction records may still quote forgotten memories: ${(err as Error).message}`) }
            }
            return synced
          })))
    })
    let result: SyncResult
    try { result = await locked() } finally { if (history) fs.rmSync(history.dir, { recursive: true, force: true }) }
    // `git pull --rebase` may have REPLACED engrams.yaml underneath us, so any
    // cached snapshot the store is holding now describes a file that no longer
    // exists in that form. This is the one place where the bytes change
    // without going through `save()`, so the cache must be invalidated here.
    this._primaryStore.invalidate()
    for (const store of this._secondaryStores.values()) store.invalidate()
    // After git pull, YAML may have changed — refresh the index.
    // PGLite path is the only backend that honors --full directly here; the
    // legacy SQLite path also reindexes on full, otherwise calls syncFromYaml.
    if (options?.full) {
      await this.reindex()
    } else {
      await this._syncIndex()
    }
    return result
  },

  syncStatus(options?: { fetch?: boolean }): SyncStatus {
    return getSyncStatus(this.paths.root, options)
  },

  async outboxCount(): Promise<number> {
    // Same entries as `listOutbox()` (pushes AND queued remote retirements),
    // so the count and the list cannot disagree.
    return (await this.listOutbox()).length
  },

  async listOutbox(): Promise<Array<{
    id: string
    /** `push`: a write waiting to reach its store (`_outbox`). `retire`: a
     *  queued DELETE of a copy the remote accepted after a forget/rescope
     *  cancelled its delivery (`_retireRemote`), listed so a
     *  stuck retirement is visible, not reported as an empty outbox.
     *  `move`: a move to a team scope that was interrupted. */
    kind: 'push' | 'retire' | 'move'
    target_scope: string
    queued_at: string
    attempt_count: number
    last_error?: string
    /** HTTP status of the last failed push, when the remote gave one. */
    last_status?: number
    /** When it was last sent; absent before the first attempt. */
    last_attempt_at?: string
    /** Set while its host is in cool-down: a flush skips the entry until then. */
    host_cooldown_until?: string
    /** Its scope was handed to another server; it is not sent there. */
    store_changed?: true
    age_days: number
    /**
     * `retrying` — the next flush may succeed; `needs_action` — it
     * cannot (a refused key, scope or content, or no writable store).
     */
    state: OutboxState
    /** One line, `needs_action` only: why retrying will not help. */
    reason?: string
    /** One line, `needs_action` only: what would. */
    next_step?: string
    /** `needs_action` only: the earliest time an automatic flush retries it. */
    next_retry_at?: string
    /** Advisory: set while a writer holds the entry's live
     *  per-entry claim — any process's, THIS instance's own in-progress flush
     *  or learn() push included: the row is not stuck, it is being delivered,
     *  until this time. Read from the claim file alone. Only the expiry is
     *  reported — the holder names a process. */
    leased_until?: string
  }>> {
    const engrams = await this._loadCached(this.paths.engrams)
    const now = Date.now()
    const out: Awaited<ReturnType<Plur['listOutbox']>> = []
    type Entry = {
      target_scope?: string; queued_at?: string; attempt_count?: number; last_error?: string
      last_attempt?: string; last_token_fp?: string; target_url?: string
    } & FailureRecord
    const idMap = this._readOutboxIdMap()
    const cooldownOf = (scope: string): number | undefined => {
      const store = this._writableStoreFor(scope)
      if (!store?.url) return undefined
      const c = isHostInCooldown(store.url, now, this.remoteHealthStatePath(), store.token)
      return c.inCooldown ? c.until : undefined
    }
    const toEntry = (id: string, kind: 'push' | 'retire', ob: Entry) => {
      const queued_at = typeof ob.queued_at === 'string' ? ob.queued_at : ''
      const queuedMs = queued_at ? Date.parse(queued_at) : NaN
      const target_scope = ob.target_scope ?? '(unknown)'
      const last_status = typeof ob.last_status === 'number' ? ob.last_status : undefined
      let verdict = classifyOutboxFailure({
        host: this._remedyHost,
        last_status,
        last_failure: ob.last_failure,
        write_failures: ob.write_failures,
        last_error: ob.last_error,
        has_store: this._hasWritableStoreFor(target_scope),
        scope: target_scope,
      })
      const attempted = (ob.attempt_count ?? 0) > 0 && ob.last_attempt ? ob.last_attempt : undefined
      const cooldown = cooldownOf(target_scope)
      // A refused key that has been replaced since is history, not the state of
      // this entry: the next flush sends it (#1505).
      const failure = recordedFailureKind(ob)
      const token = this._writableStoreFor(target_scope)?.token
      if (verdict.state === 'needs_action' && this._hasWritableStoreFor(target_scope)
        && failure !== undefined && FAILURE_POLICY[failure].reason_code === 'auth_rejected'
        && credentialChanged(ob.last_token_fp, token ? tokenHealthKey(token) : undefined)) {
        verdict = {
          state: 'retrying',
          reason: `the refusal${last_status !== undefined ? ` (${last_status})` : ''} is from before the current key, and it has not been sent with the current one`
            + (cooldown !== undefined ? ': the host is cooling down after failed requests' : ''),
          next_step: cooldown !== undefined ? 'wait for the cool-down to end; the next flush sends it' : 'the next flush sends it',
        }
      }
      // It corrects a write that is neither queued nor known on a server any more.
      const waits = (ob as Partial<QueuedWrite>).waits_for
      if (waits !== undefined && verdict.state === 'retrying' && !idMap[waits] && !engrams.some(e => e.id === waits)) {
        verdict = {
          state: 'needs_action',
          reason: `it corrects ${waits}, which is no longer on this machine and has no known copy on the server`,
          next_step: 'save it again as a new memory, then drop this one with `plur forget <id>`',
        }
      }
      const store = this._writableStoreFor(target_scope)
      if (verdict.state === 'needs_action' && addressCorrected(ob as Partial<QueuedWrite>, store?.url)) {
        verdict = { state: 'retrying', reason: 'the url of its store was changed after the last attempt', next_step: 'the next flush sends it' }
      }
      const storeChanged = (ob as Partial<QueuedWrite>).store_changed === true && !!store?.url && !sameServerCorrected(ob.target_url ?? '', store.url)
      if (storeChanged) {
        verdict = {
          state: 'needs_action',
          reason: `it was queued for another server than the one ${target_scope} now belongs to`,
          next_step: 'register the old server for this scope again, or move it with `plur rescope <id> --to <other scope>`',
        }
      }
      const nextRetry = verdict.state === 'needs_action' ? this._needsActionRetryAt(ob) : undefined
      return {
        id,
        kind,
        target_scope,
        queued_at,
        attempt_count: typeof ob.attempt_count === 'number' ? ob.attempt_count : 0,
        ...(ob.last_error ? { last_error: ob.last_error } : {}),
        ...(last_status !== undefined ? { last_status } : {}),
        ...(attempted ? { last_attempt_at: attempted } : {}),
        ...(cooldown !== undefined ? { host_cooldown_until: new Date(cooldown).toISOString() } : {}),
        ...(storeChanged ? { store_changed: true as const } : {}),
        state: verdict.state,
        ...(verdict.reason ? { reason: verdict.reason } : {}),
        ...(verdict.next_step ? { next_step: verdict.next_step } : {}),
        ...(nextRetry !== undefined && nextRetry > now ? { next_retry_at: new Date(nextRetry).toISOString() } : {}),
        // A malformed or missing timestamp reports 0, not NaN: this number is
        // rendered, and NaN in a report reads as a bug in the reporter rather
        // than as the missing data it actually is.
        age_days: Number.isFinite(queuedMs) ? Math.floor((now - queuedMs) / 86_400_000) : 0,
      }
    }
    for (const e of engrams) {
      const sd = (e as any).structured_data as { _outbox?: Entry; _retireRemote?: Entry } | undefined
      // Advisory only, read from the entry's claim file alone.
      // A live claim (any holder's, this instance's own included)
      // says the entry is being pushed now.
      const claimUntil = sd ? this._outboxClaimUntil(e.id, now) : undefined
      const leased = claimUntil ? { leased_until: claimUntil } : {}
      if (sd?._outbox && e.status !== 'retired') {
        const entry = toEntry(e.id, 'push', sd._outbox)
        const stays = staysHere(e, e.commitment !== 'draft' || this._draftsKnownTaken(entry.target_scope))
        if (stays?.why === 'readers') {
          out.push({ ...entry, ...leased, state: 'needs_action' as const, reason: stays.reason, next_step: 'keep it here, or drop it with `plur forget <id>`' })
        } else if (stays?.why === 'private') {
          // The flush holds this row whatever the store answers: retrying
          // cannot deliver it, only the user's choice can. Listed as such, so
          // `plur outbox`, status, doctor and the session start say why.
          const { next_retry_at: _never, ...rest } = entry
          out.push({
            ...rest, ...leased, state: 'needs_action' as const,
            reason: STORED_PRIVATE_REASON,
            // The same words for every such row, so summaries group them.
            next_step: 'in a terminal, send them with `plur outbox --flush --include-private`, or drop one with `plur forget <id>`',
          })
        } else if (stays) {
          out.push({
            ...entry, ...leased, state: 'needs_action' as const,
            reason: stays.reason,
            next_step: 'approve it by giving it another commitment, then `plur outbox --flush`; or drop it with `plur forget <id>`',
          })
        } else out.push({ ...entry, ...leased })
      }
      // Selected exactly as flushOutbox selects them (any status).
      if (sd?._retireRemote) {
        const maybe = (sd._retireRemote as Partial<Removal>).maybe_ids
        out.push({ ...toEntry(e.id, 'retire', sd._retireRemote), ...leased, ...(maybe?.length ? {
          state: 'needs_action' as const,
          reason: `${maybe.join(', ')} on the server has the text that was withdrawn here, and the server does not say who sent it`,
          next_step: 'if it is yours, retire it on the server, then `plur outbox --flush`; if it is not, `plur outbox --dismiss <id>` in a terminal',
        } : {}) })
      }
    }
    // One command per kind of move, so a summary of many is still one step.
    // A remote-only folder does not show the sources, so it cannot tell which are gone.
    const interrupted = this._remoteOnly ? [] : interruptedMoves(this.paths.root, engrams)
    for (const { id, row, send } of interrupted) {
      const alike = interrupted.filter(x => x.row && x.send.scope === send.scope && x.send.keep === send.keep && x.send.opted === send.opted).slice(0, 20).map(x => x.id)
      const command = plurCommand(['rescope', ...alike, '--to', { scope: send.scope }, ...(send.keep ? ['--keep-local'] : []), ...(send.opted ? ['--include-private'] : [])], { store: this.paths.root })
      const queuedMs = Date.parse(send.at ?? '')
      out.push({
        id, kind: 'move' as const, target_scope: send.scope, queued_at: send.at ?? '', attempt_count: 1,
        state: 'needs_action' as const,
        reason: `the move to ${send.scope} was interrupted, ${row ? 'so the memory may be there as well as here' : 'and the memory is gone from this machine; a copy may be there'}`,
        next_step: !row ? `keep the copy on the server with \`plur outbox --dismiss ${id}\` in a terminal, or remove it with \`plur forget ${id}\`` : command ? `run it again to settle it: \`${command}\`` : 'run the same move again with `plur rescope <id> --to <scope>`',
        age_days: Number.isFinite(queuedMs) ? Math.max(0, Math.floor((now - queuedMs) / 86_400_000)) : 0,
      })
    }
    // A correction goes after the write it corrects, so it waits for whatever
    // that one waits for (#1722). Repeated for a correction of a correction.
    const pushes = new Map(out.filter(e => e.kind === 'push').map(e => [e.id, e]))
    for (let found = true; found;) {
      found = false
      for (const e of engrams) {
        const entry = pushes.get(e.id)
        const waits = ((e as any).structured_data?._outbox as Partial<QueuedWrite> | undefined)?.waits_for
        const target = waits === undefined ? undefined : pushes.get(waits)
        if (entry?.state !== 'retrying' || target?.state !== 'needs_action') continue
        Object.assign(entry, { state: 'needs_action', reason: `it waits for ${waits}: ${target.reason}`, next_step: target.next_step })
        found = true
      }
    }
    return out
  },

  outboxClaimsProblem(): string | undefined {
    try {
      makeStoreDir(this.outboxClaimsDir())
      fs.accessSync(this.outboxClaimsDir(), fs.constants.W_OK)
      return undefined
    } catch (err) {
      return (err as Error).message
    }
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

  async pendingRemoval(id: string): Promise<{ scope: string; server: string; rows: Array<{ id: string; statement?: string }>; moved?: true } | null> {
    const row = (await this._loadCached(this.paths.engrams)).find(e => e.id === id)
    const sends = row || this._remoteOnly ? [] : readMoves(this.paths.root)[id] ?? []
    if (sends.length > 0) {
      const rows = []
      for (const m of sends) {
        const s = (this.config.stores ?? []).find(x => x.url && x.scope === m.scope && sameServerCorrected(m.url, x.url))
        const driver = s && this._getRemoteDriver({ url: s.url!, token: s.token, scope: s.scope })
        const found = await driver?.findWrites([m]).catch(() => null)
        for (const rid of [...found?.ours ?? [], ...found?.maybe ?? []]) rows.push({ id: rid, statement: (await driver!.getById(rid).catch(() => null))?.statement })
      }
      return { scope: [...new Set(sends.map(m => m.scope))].join(', '), server: [...new Set(sends.map(m => safeOrigin(m.url)))].join(', '), rows, moved: true }
    }
    const entry = (row as any)?.structured_data?._retireRemote as Removal | undefined
    if (!entry?.maybe_ids?.length) return null
    const s = (this.config.stores ?? []).find(x => x.url && x.scope === entry.target_scope && sameServerCorrected(entry.target_url, x.url))
    const driver = s && this._getRemoteDriver({ url: s.url!, token: s.token, scope: s.scope })
    const rows = []
    for (const rid of entry.maybe_ids) rows.push({ id: rid, statement: (await driver?.getById(rid).catch(() => null))?.statement })
    return { scope: entry.target_scope, server: safeOrigin(entry.target_url), rows }
  },

  async dismissRemoval(id: string, options?: OwnerConfirmedOption): Promise<string[]> {
    this._assertWritable()
    if (options?.ownerConfirmed !== true) throw new Error('Dismissing a pending removal is the owner\'s decision: run `plur outbox --dismiss <id>` in a terminal.')
    const dismissed = await this._withStoreLock(this.paths.engrams, async () => {
      const corpus = await this._primaryStore.load()
      const row = corpus.find(e => e.id === id) as any
      const sends = row || this._remoteOnly ? [] : readMoves(this.paths.root)[id] ?? []
      if (sends.length > 0) {
        editMoves(this.paths.root, m => { delete m[id] })
        return { ids: [] as string[], scope: sends[0].scope }
      }
      const entry = row?.structured_data?._retireRemote as Removal | undefined
      if (!entry?.maybe_ids?.length) throw new Error(`${id} has no removal that waits for a decision.`)
      const { maybe_ids, ...rest } = entry
      const { _retireRemote: _was, ...sd } = row.structured_data
      const left = settleRemoval(rest, { ids: [], keys: (entry.sends ?? []).map(x => x.key) })
      row.structured_data = { ...sd, ...(left ? { _retireRemote: left } : {}) }
      await this._updateEngrams(corpus, [row])
      return { ids: maybe_ids, scope: entry.target_scope }
    })
    this._appendHistory({
      event: 'removal_dismissed', engram_id: id, timestamp: this._now().toISOString(),
      data: { server_ids: dismissed.ids, scope: dismissed.scope },
    })
    return dismissed.ids
  },

  _needsActionRetryAt(ob: { last_attempt?: string }): number | undefined {
    const last = typeof ob.last_attempt === 'string' ? Date.parse(ob.last_attempt) : NaN
    return Number.isFinite(last) ? last + NEEDS_ACTION_RETRY_MS : undefined
  },

  async flushOutbox(options: { timeoutMs?: number; force?: boolean; includePrivate?: boolean } = {}): Promise<{ flushed: number; failed: number; deferred: number; held: number; skipped: number; expired_warnings: string[] }> {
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
      const marked = corpus.filter(e => Plur._stillQueued(e) && isStoredPrivate(e))
      if (marked.length === 0) return
      for (const e of marked) delete (e as { visibility?: unknown }).visibility
      await this._updateEngrams(corpus, marked)
    })
  },

  async _runOutboxFlush(options: { timeoutMs?: number; force?: boolean; includePrivate?: boolean }, upload?: { ids: Set<string>; results: Map<string, UploadLocalResult> }): Promise<{ flushed: number; failed: number; deferred: number; held: number; skipped: number; expired_warnings: string[] }> {
    this._assertWritable()
    const problem = this.outboxFileProblem()
    if (problem) throw new Error(`outbox.yaml cannot be read, so queued team writes were not sent: ${problem}`)
    // The caller said to send the queued rows that are marked private: the
    // mark comes off the rows first, durably, so the flush below (which holds
    // any row still marked) and every later retry treat them as shared.
    if (options.includePrivate === true) await this._unmarkQueuedPrivate()
    // The network budget. Started by the flush itself once the local load is
    // done, so a large store does not spend it on disk.
    const budget = new AbortController()
    let budgetTimer: NodeJS.Timeout | undefined
    const startBudget = () => {
      if (options.timeoutMs !== undefined && !budgetTimer) {
        budgetTimer = setTimeout(() => budget.abort(), Math.max(0, options.timeoutMs))
      }
    }
    // Ids this flush marks in `_outboxInFlight`, released however it ends.
    const claimed = new Set<string>()
    // Per-entry claims this flush takes; released however it ends.
    const entryClaims = new Set<string>()
    try {
      return await this._flushOutboxClaimed(claimed, budget.signal, options.force === true, startBudget, entryClaims, upload)
    } finally {
      if (budgetTimer) clearTimeout(budgetTimer)
      // The per-entry claims are released however the flush ended, a thrown
      // merge-back included. The idempotency key lives on the
      // outbox row, so the retry does not need the claim to remember anything.
      for (const id of entryClaims) this._releaseOutboxClaim(id)
      for (const id of claimed) this._outboxInFlight.delete(id)
    }
  },

  async _flushOutboxClaimed(claimed: Set<string>, budget: AbortSignal, force: boolean, startBudget: () => void, entryClaims: Set<string>, upload?: { ids: Set<string>; results: Map<string, UploadLocalResult> }): Promise<{ flushed: number; failed: number; deferred: number; held: number; skipped: number; expired_warnings: string[] }> {
    // The re-guard below promises the target scope's CURRENT policy; without
    // this a long-running process would flush against the config it started
    // with.
    this.reloadConfigIfChanged()
    let flushed = 0
    let failed = 0
    let deferred = 0
    let held = 0
    let skipped = 0
    /** Outbox metadata changed without a delivery or a failure (a cut). */
    let metadataDirty = false
    /** Warn once per host, not once per queued engram. */
    const cooldownSkippedHosts = new Set<string>()
    /** Servers and keys that answered 429 during this flush: the rest of their queue waits for the next one. */
    const rateLimited = new Set<string>()
    const credentialKey = (s: StoreEntry): string => `${normalizeEndpointUrl(s.url!)}\u0000${s.token ?? ''}`
    const expired_warnings: string[] = []
    const TTL_MS = 7 * 24 * 60 * 60 * 1000
    let now = new Date()
    type OutboxEntry = QueuedWrite
    /**
     * Back off an entry the store has already refused in a way a retry
     * cannot fix. Nothing about it changes; it is only not dialled. `force` —
     * the explicit flush — dials it.
     */
    const heldBack = (outbox: OutboxEntry, { token: currentToken, url }: StoreEntry): boolean => {
      if (force || addressCorrected(outbox, url)) return false
      const kind = recordedFailureKind(outbox)
      if (kind === undefined) return false
      if (FAILURE_POLICY[kind].reason_code === 'auth_rejected' &&
        credentialChanged(outbox.last_token_fp, currentToken ? tokenHealthKey(currentToken) : undefined)) return false
      const verdict = classifyOutboxFailure({
        last_status: outbox.last_status, last_failure: outbox.last_failure, write_failures: outbox.write_failures,
        last_error: outbox.last_error,
      })
      const retryAt = verdict.state === 'needs_action' ? this._needsActionRetryAt(outbox)
        // A write the server keeps failing on is retried with growing pauses.
        : FAILURE_POLICY[kind].perWrite ? Date.parse(outbox.last_attempt) + perWriteBackoffMs(outbox.write_failures ?? 0) : undefined
      return retryAt !== undefined && retryAt > now.getTime()
    }
    const warnIfOld = (engram: Engram, outbox: OutboxEntry): void => {
      const ageMs = now.getTime() - new Date(outbox.queued_at).getTime()
      if (ageMs > TTL_MS) {
        expired_warnings.push(
          `${engram.id} queued ${outbox.queued_at} (${Math.floor(ageMs / 86400000)}d ago) — consider manual resolution`
        )
      }
    }
    /**
     * Will this queued row be POSTed now, and to which store? A row that will
     * not (held back, no store, host in cooldown) needs no network call, so
     * it is not claimed, and a flush that attempts nothing writes nothing.
     * Consulted at
     * selection AND again right before the push, since this flush's own
     * failures can open a host's breaker mid-batch.
     */
    const routeFor = (engram: Engram, outbox: OutboxEntry):
      { storeEntry: StoreEntry } | { skip: 'failed' | 'skipped'; warning?: string } => {
      const stays = staysHere(engram)
      // A queued row whose stored visibility is `private` is held, never
      // pushed. A save made private is never queued, so this is a row queued
      // by a version that wrote `private` on every row (and that could queue
      // one the user HAD marked), a row marked private after it was queued, or
      // a hand edit. PLUR cannot tell which, so it stays here: nothing is
      // dialled, nothing is written, the entry stays queued. The explicit
      // opt-ins (`flushOutbox({ includePrivate: true })`, `uploadLocal`'s
      // `includePrivate`) remove the mark BEFORE the flush, so a row that
      // still carries it here was never opted in.
      if (stays?.why === 'readers') {
        return { skip: 'failed', warning: `${engram.id}: NOT pushed — ${READERS_STAY_REASON}. It stays on this machine; \`plur forget ${engram.id}\` drops it.` }
      }
      if (stays) {
        return {
          skip: 'failed',
          warning: `${engram.id}: NOT pushed — ${STORED_PRIVATE_REASON}. It stays on this machine, still queued; `
            + `\`plur outbox --flush --include-private\` sends every queued memory marked private, `
            + `\`plur forget ${engram.id}\` drops it.`,
        }
      }
      // Invariant `_outbox ⇒ scope === _outbox.target_scope`. Every in-process
      // writer keeps it (rescope() and updateEngram() cancel or retarget, and
      // cross-scope recurrence never widens a queued row). Kept as DEFENCE: a
      // hand-edited engrams.yaml, an older client sharing the store, or an
      // update that supplies its own `_outbox` can still break it, and pushing
      // such a row would deliver it, carrying its scope, to another store. Held
      // back, loudly and non-destructively: the entry stays queued, so
      // rescoping the engram decides where it goes.
      if (engram.scope !== outbox.target_scope) {
        return {
          skip: 'failed',
          warning: `${engram.id}: NOT pushed — its scope is now "${engram.scope}" but it was queued for `
            + `"${outbox.target_scope}". Rescope it (to "${outbox.target_scope}" to deliver, or to a local `
            + `scope to cancel the delivery).`,
        }
      }
      // A scope two servers now claim is held, never pushed to whichever is
      // listed first: the same refusal as learn, non-destructively —
      // the row stays queued until one of the entries is removed.
      const target = resolveScopeTarget(outbox.target_scope, this.config.stores ?? [])
      if (target.kind === 'local' && target.entry?.path) {
        return { skip: 'failed', warning: `${engram.id}: NOT pushed — scope "${outbox.target_scope}" now belongs to a local path store; the save stays queued. Rescope or forget it explicitly.` }
      }
      if (target.kind === 'conflict') {
        return {
          skip: 'failed',
          warning: `${engram.id}: NOT pushed — scope "${outbox.target_scope}" is claimed by two servers `
            + `(${target.servers.join(', ')}). Remove it from one of them in config.yaml; the save stays queued.`,
        }
      }
      // Resolve the remote driver from current config (tokens are never stored in the outbox).
      const storeEntry = this._writableStoreFor(outbox.target_scope)
      if (!storeEntry) {
        return { skip: 'failed', warning: `${engram.id}: no matching remote store for scope ${outbox.target_scope}` }
      }
      // The scope was handed to another server on purpose: what was queued for
      // the old one is not that server's to receive. A server that only moved
      // (its entry's url was edited) is sent its queue as before.
      if (outbox.store_changed && !sameServerCorrected(outbox.target_url, storeEntry.url!)) {
        return { skip: 'failed', warning: `${engram.id}: NOT pushed — it was queued for another server than the one "${outbox.target_scope}" now belongs to` }
      }
      // This folder sends that server nothing on its own. Its saves wait for
      // a flush from another folder; an explicit flush or upload sends them.
      if (!force && !upload && this._withholdsServer(storeEntry.url!)) {
        return { skip: 'skipped', warning: `${storeEntry.url}: skipped — this folder is not one its server is contacted from (it does not list this repository, or the folder's .plur.yaml is not trusted). Queued engrams stay queued; \`plur outbox --flush\` sends them now.` }
      }
      // Consult the per-host breaker the recall leg maintains, so N queued engrams for a down host do not cost N
      // timeouts per session start; skipped engrams stay queued. Use `remoteHealthStatePath()` (from `paths.root`),
      // NOT `remoteHealthPath()` (from PLUR_PATH), so both legs share one reachability opinion.
      const healthPath = this.remoteHealthStatePath()
      // Per credential: a 429 on another token for
      // this url does not park this one.
      if (rateLimited.has(credentialKey(storeEntry))) return { skip: 'skipped' }
      const cooldown = isHostInCooldown(storeEntry.url!, Date.now(), healthPath, storeEntry.token)
      if (cooldown.inCooldown) {
        if (cooldownSkippedHosts.has(normalizeEndpointUrl(storeEntry.url!))) return { skip: 'skipped' }
        cooldownSkippedHosts.add(normalizeEndpointUrl(storeEntry.url!))
        const secs = Math.max(1, Math.ceil(((cooldown.until ?? 0) - Date.now()) / 1000))
        return {
          skip: 'skipped',
          warning: `${storeEntry.url}: skipped — ${cooldown.reason === 'rate_limit' ? 'rate-limited' : 'circuit breaker open'}, `
            + `retrying in ~${secs}s. Queued engrams stay queued.`,
        }
      }
      return { storeEntry }
    }
    const holdBack = (r: { skip: 'failed' | 'skipped'; warning?: string }): void => {
      if (r.warning) expired_warnings.push(r.warning)
      if (r.skip === 'failed') failed++
      else skipped++
    }
    type RetireEntry = Removal
    const retireStoreFor = (entry: RetireEntry): StoreEntry | undefined => (this.config.stores ?? []).find(
      s => s.url && s.scope === entry.target_scope && sameServerCorrected(entry.target_url, s.url),
    )

    // Per-entry claims are the one duplicate-push guard (leases alone
    // duplicate after a crash; claims alone suffice). There are no row leases,
    // so selection needs no store lock — the merge-back below still merges
    // into a fresh read under it.
    // Stamped BEFORE the load, so the rows are at least as new as the stamp:
    // the re-read after claiming trusts this read while
    // the store file is unchanged.
    /** Changes to queue entries this flush makes: applied to its own copy at once, and to the entry on disk at the end. */
    const changes = new Map<string, Array<{ key: string | undefined; apply: (w: OutboxEntry) => void }>>()
    const change = (e: Engram, apply: (w: OutboxEntry) => void): void => {
      const ob = (e as any).structured_data._outbox as OutboxEntry
      changes.set(e.id, [...(changes.get(e.id) ?? []), { key: ob.idempotency_key, apply }])
      apply(ob)
    }
    const become = (ob: OutboxEntry, now: OutboxEntry): void => {
      for (const k of Object.keys(ob)) delete (ob as unknown as Record<string, unknown>)[k]
      Object.assign(ob, now)
    }
    const rowsSeen: RowsSeen = { stamp: this._engramsFileStamp(), keys: new Map(), leaving: new Map() }
    let engrams: Engram[] = await this._primaryStore.load()
    if (this._queuedStore?.hasLegacyQueue) {
      await this._withStoreLock(this.paths.engrams, () => this._moveLegacyQueue())
      rowsSeen.stamp = this._engramsFileStamp()
      engrams = await this._primaryStore.load()
    }
    // Withdrawn by hand or by an older version, after a send that may have
    // landed: the copy on the server goes.
    const withdrawn = (e: Engram): boolean => Plur._stillQueued(e) && staysHere(e) !== null && hasOpenSends((e as any).structured_data._outbox)
    const moves = readMoves(this.paths.root)
    if (engrams.some(withdrawn) || hasWithdrawnMove(moves, engrams)) {
      await this._withStoreLock(this.paths.engrams, async () => {
        const corpus = await this._primaryStore.load()
        const at = this._now().toISOString()
        // `_updateEngrams` queues the removals of withdrawn moves.
        const changed = corpus.filter(e => (withdrawn(e) && withdrawHeld((e as any).structured_data, at)) || hasWithdrawnMove(moves, [e]))
        await this._updateEngrams(corpus, changed)
      }, { retryIfLost: true })
      rowsSeen.stamp = this._engramsFileStamp()
      engrams = await this._primaryStore.load()
    }
    noteRows(rowsSeen, engrams)
    now = new Date()
    // A row this process is pushing right now (`_outboxInFlight`: learn()'s
    // immediate push, a concurrent flush) is not ours to push; another
    // process's push is kept off by the claim taken in the push loop.
    const free = (e: Engram) => !this._outboxInFlight.has(e.id)
    // Skip retired engrams: a retired engram must not be pushed to the
    // remote and resurrected. The cancel-outbox path in forget() strips _outbox
    // on retirement; this guard covers any path that retires without
    // explicitly cancelling (e.g. direct YAML edits, older client versions).
    const pending: Engram[] = engrams.filter(e => {
      if (upload && !upload.ids.has(e.id)) return false
      if (!Plur._stillQueued(e) || !free(e)) return false
      // A row owing a retire is decided in the push loop (after its retire).
      if ((e as any).structured_data._retireRemote) return true
      const outbox = (e as any).structured_data._outbox as OutboxEntry
      const route = routeFor(e, outbox)
      if ('storeEntry' in route) {
        if (!heldBack(outbox, route.storeEntry)) return true
        held++
        return false
      }
      // Not attempted now: reported, and nothing is written.
      warnIfOld(e, outbox)
      holdBack(route)
      return false
    })
    for (const e of pending) { this._outboxInFlight.add(e.id); claimed.add(e.id) }
    // Queued "retire on remote" entries — retired or rescoped
    // rows whose remote copy was accepted after the delivery was cancelled.
    // A row can carry both (retargeted to another store while the push to the
    // old one was in flight); it is claimed by
    // THIS flush through `pending`, so it is not skipped as in flight: the
    // old copy is retired here, before the push to the new store below. Two
    // concurrent retirers are harmless: `removeIdempotent` treats 404/410 as done.
    const pendingClaimed = new Set(pending.map(e => e.id))
    const retiring: Engram[] = engrams.filter(e => {
      if (upload && !upload.ids.has(e.id)) return false
      const entry = (e as any).structured_data?._retireRemote as RetireEntry | undefined
      if (!entry || !(pendingClaimed.has(e.id) || free(e))) return false
      if (retireStoreFor(entry)) return true
      // No store to send the DELETE to: reported, nothing written.
      expired_warnings.push(
        `${e.id}: remote copy ${entry.server_id} is queued for retirement on "${entry.target_scope}", `
        + `but no store with that url and scope is configured — still queued.`,
      )
      failed++
      return false
    })
    for (const e of retiring) { this._outboxInFlight.add(e.id); claimed.add(e.id) }
    // Nothing to attempt: no merge-back, no write.
    if (pending.length === 0 && retiring.length === 0) {
      return { flushed, failed, deferred, held, skipped, expired_warnings }
    }

    // Every entry's idempotency key is ON ITS ROW before its first
    // POST. Rows queued by clients that predate keys get one minted and
    // persisted here, under the store lock, before anything is posted — so a
    // merge-back that later throws cannot cost the retry its key.
    /** Rows whose send this flush has counted on disk. */
    const marked = await this._persistMissingOutboxKeys(pending, rowsSeen)
    // The network budget starts NOW, after the local reads and writes.
    startBudget()

    // Push supersedes TARGETS before the engrams that supersede them, so the server id of the target is known when
    // the correction is pushed; a dropped edge leaves the stale statement live at equal weight. This is a
    // TOPOLOGICAL SORT, not a comparator (see `orderBySupersedes`).
    const supersedesTargets = (e: Engram): string[] => {
      const rel = (e as any).relations?.supersedes
      return Array.isArray(rel) ? rel.filter((x: unknown): x is string => typeof x === 'string') : []
    }
    const ordered = orderBySupersedes(pending, supersedesTargets)
    pending.length = 0
    pending.push(...ordered)
    /**
     * local id -> server-assigned id.
     *
     * Seeded from the PERSISTED map so an edge whose target left in an earlier
     * flush still resolves; a mapping is only trusted for the host that
     * produced it, since server ids are per-store. Grown as this flush
     * proceeds, and written back at the end.
     */
    const persistedIdMap = this._readOutboxIdMap()
    const localToServer = new Map<string, string>()
    let idMapDirty = false

    /**
     * Engrams this flush DEMOTED to local/private on a policy change.
     *
     * Tracked explicitly because the merge-back applies fields, not rows: a
     * demotion changes `scope` and `visibility` as well as the structured-data
     * markers, and those two are ordinary engram fields that a concurrent
     * `rescope` also writes. Carrying them for every survivor would revert
     * that; carrying them only for the ids this flush actually demoted does
     * not.
     */
    const demotedIds = new Set<string>()
    const demotedKeys = new Map<string, string | undefined>()
    /**
     * Entries found already delivered (or re-queued) by another writer once
     * claimed. Left out of the merge-back entirely: this flush's snapshot of
     * them is stale and must not be written over the current row.
     */
    const leftToOthers = new Set<string>()

    // Retire accepted-after-cancel remote copies. A DELETE by the
    // server id the remote assigned; 404/410 means already gone (done). The
    // outcome is merged below: `undefined` = done (entry removed), otherwise
    // the entry with its attempt bookkeeping bumped.
    const retireOutcome = new Map<string, { done: { ids: string[]; keys: string[] }; note: (r: RetireEntry) => void }>()
    for (const row of retiring) {
      // Out of budget: leave it queued, untouched, for next time.
      if (budget.aborted) { deferred++; continue }
      const entry = (row as any).structured_data._retireRemote as RetireEntry
      const storeEntry = retireStoreFor(entry)
      if (!storeEntry) {
        expired_warnings.push(
          `${row.id}: remote copy ${removalIds(entry).join(', ')} is queued for retirement on "${entry.target_scope}", `
          + `but no store with that url and scope is configured — still queued.`,
        )
        failed++
        continue
      }
      if (!force && this._withholdsServer(storeEntry.url!)) { deferred++; continue }
      const driver = this._getRemoteDriver({ url: storeEntry.url!, token: storeEntry.token, scope: storeEntry.scope })
      const done: { ids: string[]; keys: string[] } = { ids: [], keys: [] }
      const remove = async (id: string): Promise<void> => {
        await driver.removeIdempotent(id)
        removed = true
        this._appendHistory({
          event: 'engram_retired',
          engram_id: row.id,
          timestamp: this._now().toISOString(),
          data: { reason: 'withdrawn locally after it was sent', routed_to: 'remote', scope: entry.target_scope, server_id: id, outbox_flush: true },
        })
      }
      let maybe: string[] = []
      let removed = false
      try {
        for (const id of removalIds(entry)) { await remove(id); done.ids.push(id) }
        if (entry.sends?.length) {
          // A request that may still carry it is on the wire: "not there" would
          // prove nothing yet. The claim is held for as long as that lasts.
          if (this._outboxClaimUntil(row.id, Date.now())) {
            retireOutcome.set(row.id, { done, note: () => {} })
            if (removed) metadataDirty = true
            deferred++
            continue
          }
          // Only a row stored under one of our keys is ours to remove.
          const found = await driver.findWrites(entry.sends)
          for (const id of found.ours) await remove(id)
          maybe = found.maybe
          if (maybe.length === 0) done.keys.push(...entry.sends.map(x => x.key))
          else {
            expired_warnings.push(`${row.id}: ${maybe.join(', ')} on "${entry.target_scope}" has the text that was withdrawn here. The server does not say who sent it, so it was not removed. If it is yours, retire it there; the next flush then settles this.`)
          }
        }
        retireOutcome.set(row.id, { done, note: r => {
          if (maybe.length > 0) { r.maybe_ids = maybe; r.last_attempt = now.toISOString(); r.attempt_count += 1; r.last_error = '' }
        } })
        if (maybe.length > 0) failed++
        else if (removed) flushed++
        else metadataDirty = true
      } catch (err) {
        const failure = classifyRemoteFailure(err)
        retireOutcome.set(row.id, { done, note: r => {
          r.last_attempt = now.toISOString()
          r.attempt_count = (r.attempt_count ?? 0) + 1
          r.last_error = (err as Error).message
          recordFailure(r, failure)
        } })
        failed++
        logger.warning(`[plur:outbox] removing what the server holds of ${row.id} failed: ${(err as Error).message}`)
      }
    }
    /** Where each pushed id went, for queuing a retire if it was cancelled meanwhile. */
    const pushedTo = new Map<string, { url: string; scope: string }>()
    /** Pushes the server answered with a memory it already had. */
    const maybeTheirs = new Set<string>()
    const sentText = new Map<string, string>()
    /** Sends that got no usable answer. */
    const unheard = new Map<string, Parameters<typeof withdrawUnheard>[1]>()
    // A configuration-only server replacement changes the endpoint, not the
    // queued write. Keep its admitted identity separate from the actual
    // receipt endpoint so acknowledgment cannot erase a newer queued write.
    const admittedWrites = new Map<string, { url: string; scope: string; key: string }>()

    for (const engram of pending) {
      // Out of budget: leave the rest queued, untouched, for next time.
      if (budget.aborted) { deferred++; continue }
      const outbox = (engram as any).structured_data._outbox as OutboxEntry

      // Never post without the key already on the row. Only a failed
      // key write above leaves one keyless; it waits for the next flush.
      if (!outbox.idempotency_key) {
        expired_warnings.push(`${engram.id}: its idempotency key could not be saved — left for the next flush`)
        deferred++
        continue
      }

      // Claim the entry before touching the network — one pusher at a
      // time (another flush in any process, or learn()'s own background push).
      const claim = this._claimOutboxEntry(engram.id, () => outbox.idempotency_key!)
      if (claim.status === 'busy') {
        if (claim.error) {
          // Say on the row why it is held, so `plur outbox`,
          // doctor and status show it. Not a push attempt: attempt_count and
          // last_attempt are untouched. Written back by the merge below.
          const why = `${OUTBOX_CLAIM_ERROR_PREFIX}${claim.error}`
          change(engram, w => { w.last_error = why })
          metadataDirty = true
        }
        expired_warnings.push(claim.error
          ? `${engram.id}: its push claim could not be recorded (${claim.error}) — left queued for a later flush`
          : `${engram.id}: another writer is pushing it right now — left to that writer`)
        deferred++
        continue
      }
      entryClaims.add(engram.id)

      // The claim guards the ROW, not this flush's snapshot of it. The snapshot was loaded before any network round-trip; since
      // then another writer may have pushed this entry, removed its row and
      // released its claim. Both removal paths delete the row BEFORE they
      // release, so reading it now, under our claim, sees that. Gone, or
      // re-queued under a different key: someone else owns it — leave it.
      if (!(await this._outboxRowStillQueued(engram.id, outbox.idempotency_key, rowsSeen))) {
        leftToOthers.add(engram.id)
        continue
      }
      // What is on disk now counts: another writer may have attempted it since.
      const current = rowsSeen.writes?.get(engram.id)
      if (current && current !== outbox) become(outbox, structuredClone(current))
      // Marked private, or given named readers, since the snapshot: `routeFor` below holds it.
      const asNow = rowsSeen.leaving.get(engram.id)
      if (asNow) takeLeaving(engram, asNow)

      // A row still owing a retire of an older
      // remote copy is delivered only once that retire is done. Pushing first
      // and then losing the row on hand-off would drop the retire entry with it.
      const owedRetire = (engram as any).structured_data._retireRemote as RetireEntry | undefined
      let owes = false
      if (owedRetire) {
        const outcome = retireOutcome.get(engram.id)
        const left = outcome ? settleRemoval(owedRetire, outcome.done) : owedRetire
        // On another server or scope it does not hold up this delivery; the
        // row then stays, without its text, to carry it.
        for (let x = left; x; x = x.then) if (x.target_scope === outbox.target_scope && sameServer(x.target_url, outbox.target_url)) owes = true
        if (owes) {
          expired_warnings.push(
            `${engram.id}: NOT pushed yet — its earlier remote copy ${removalIds(owedRetire).join(', ')} must be retired `
            + `first (still queued; the next flush retries both).`,
          )
          failed++
          continue
        }
      }

      // Earlier pushes and the row claim await external work. Re-read the
      // destination and retry credential at admission, not only at selection.
      this.reloadConfigIfChanged()
      warnIfOld(engram, outbox)
      const route = routeFor(engram, outbox)
      if (!('storeEntry' in route)) { holdBack(route); continue }
      const { storeEntry } = route
      if (heldBack(outbox, storeEntry)) { held++; continue }
      const attemptedTokenFp = storeEntry.token ? tokenHealthKey(storeEntry.token) : undefined

      const driver = this._getRemoteDriver({ url: storeEntry.url!, token: storeEntry.token, scope: storeEntry.scope })
      if (staysHere(engram, engram.commitment !== 'draft' || await this._takesDrafts(driver))) {
        expired_warnings.push(`${engram.id}: NOT pushed — it is a draft waiting for review, and ${safeOrigin(storeEntry.url!)} does not take drafts. Approve it and it is sent.`)
        held++
        continue
      }

      // Clean copy without outbox metadata for the remote.
      const cleanEngram = { ...engram } as any
      const sd = { ...(cleanEngram.structured_data ?? {}) }
      delete sd._outbox
      if (Object.keys(sd).length === 0) {
        delete cleanEngram.structured_data
      } else {
        cleanEngram.structured_data = sd
      }

      // Re-run the leak guard against the TARGET scope's CURRENT policy before
      // pushing. The queue-time verdict can go stale: a user may tighten the
      // scope's `sensitivity.forbid` before the flush (up to the 7-day TTL
      // later). If it now offends, demote in place (scope→local/private, drop
      // _outbox) and skip the push, like every other egress path.
      const scanText = (() => {
        const fields = this._engramContextFields(cleanEngram as Engram)
        return fields ? `${cleanEngram.statement}\n${JSON.stringify(fields)}` : cleanEngram.statement
      })()
      const offending = this._offendingHitsForScope(scanText, outbox.target_scope)
      if (isRemoteOnlyQueued(engram) && !this._isDeliverableTeamScope(outbox.target_scope)) {
        // A remote-only save goes only to a deliverable team scope; else it is held.
        const why = `held: "${outbox.target_scope}" is not a team scope served by a writable team store; ` +
          'a save from a remote-only folder is never sent elsewhere or kept locally — forget it, or add the team store'
        change(engram, w => { w.last_attempt = now.toISOString(); w.last_error = why })
        metadataDirty = true
        expired_warnings.push(`${engram.id}: remote-only save held — "${outbox.target_scope}" is not a deliverable team scope`)
        failed++
        continue
      }
      if (offending.length > 0 && isRemoteOnlyQueued(engram)) {
        // A save from a remote-only folder is never demoted to a local row:
        // it stays queued, not pushed, and says why.
        const patterns = [...new Set(offending.map(h => h.pattern))].join(', ')
        const why = `held: sensitive content (${patterns}) is now forbidden by scope ${outbox.target_scope}'s policy; ` +
          'a save from a remote-only folder is never kept locally — forget it, or relax the policy'
        change(engram, w => { w.last_attempt = now.toISOString(); w.last_error = why })
        metadataDirty = true
        expired_warnings.push(`${engram.id}: sensitive content (${patterns}) now forbidden by scope ${outbox.target_scope}'s policy — remote-only save held in the queue, not pushed and not kept locally`)
        failed++
        continue
      }
      if (offending.length > 0) {
        const patterns = [...new Set(offending.map(h => h.pattern))].join(', ')
        const localIdx = engrams.findIndex(e => e.id === engram.id)
        if (localIdx !== -1) {
          const local = engrams[localIdx] as any
          const lsd = { ...(local.structured_data ?? {}) }
          delete lsd._outbox
          lsd._demoted = { from: outbox.target_scope, to: 'local', patterns }
          local.structured_data = lsd
          local.scope = 'local'
          local.visibility = 'private'
          demotedIds.add(engram.id)
          demotedKeys.set(engram.id, outbox.idempotency_key)
        }
        expired_warnings.push(
          `${engram.id}: sensitive content (${patterns}) now forbidden by scope ${outbox.target_scope}'s policy — demoted to local/private, not pushed`,
        )
        logger.warning(
          `[plur:outbox] ${engram.id} held back from "${outbox.target_scope}" — policy tightened since queue-time; demoted to local/private (${patterns}).`,
        )
        failed++
        continue
      }

      // The first attempt under this key builds the body; a retry sends that one.
      let body = frozenBody(outbox, cleanEngram, storeEntry.url!)
      // The kept body can be older than the row just scanned. One the rules
      // forbid now is not repeated: the row's version goes out as a new write
      // and corrects the old one where that landed.
      if (body !== undefined) {
        const kept = JSON.parse(body) as Engram
        if (this._offendingHitsForScope(`${kept.statement}\n${JSON.stringify(this._engramContextFields(kept) ?? {})}`, outbox.target_scope).length > 0) body = undefined
      }
      if (body === undefined) {
        // Built before for this server, so the content was changed since.
        const changedContent = !!outbox.body && sameServer(outbox.body_url ?? '', storeEntry.url!)
        const open = changedContent ? openSends(outbox).keys : outbox.unsettled ?? []
        let ours: string[] = []
        // Earlier versions were sent and no answer came back. Those that did
        // land are corrected by this one. Looked up, so the old text is not sent
        // again; until the server can be asked, this one waits.
        if (open.length > 0) {
          try {
            const found = await driver.findWrites(open)
            ours = found.ours
            // Replacing a teammate's memory cannot be undone from here; a
            // duplicate can be retired by whoever sees it.
            if (found.maybe.length > 0) {
              expired_warnings.push(`${engram.id}: possible duplicate on ${safeOrigin(storeEntry.url!)} — ${found.maybe.join(', ')} has the text this memory had before it was edited. `
                + `The server does not say who sent it, so it was left as it is. If it is yours, retire it there.`)
            }
          } catch (err) {
            const failure = classifyRemoteFailure(err)
            change(engram, w => {
              recordFailure(w, failure)
              w.last_error = `could not check what the server holds of an earlier version: ${(err as Error).message}`
              w.last_attempt = now.toISOString()
              w.attempt_count += 1
              w.last_token_fp = attemptedTokenFp
            })
            if (FAILURE_POLICY[failure.kind].breaker) recordWriteOutcome(storeEntry.url!, false, Date.now(), this.remoteHealthStatePath())
            failed++
            continue
          }
        }
        // An edge to a write still queued is not representable yet: a half-record
        // would leave two live, contradictory statements. An edge to a purely
        // local engram never is, so it is dropped, and said.
        const edges = this._wireSupersedes(cleanEngram as Engram, storeEntry.url!, engrams, { idMap: persistedIdMap, serverKnows: outbox.server_edges })
        if (edges.waits_for) {
          expired_warnings.push(
            `${engram.id}: NOT pushed — it supersedes ${edges.waits_for}, which could not be resolved in `
            + `"${outbox.target_scope}". Pushing it would create two live, equally-authoritative records `
            + `for the same fact, and tension scans skip supersedes-linked pairs so nothing would flag it. `
            + `Still queued: it goes once ${edges.waits_for} has been pushed. \`plur outbox\` says if that one needs action first.`,
          )
          if (outbox.waits_for !== edges.waits_for) change(engram, w => { w.waits_for = edges.waits_for })
          failed++
          continue
        }
        const url = storeEntry.url!
        const saved = await this._editQueuedWrite(engram.id, outbox.idempotency_key, w => {
          if (changedContent) become(w, reviseWrite(w, false))
          correctAlso(w, ours, url)
          delete w.unsettled
          freezeBody(w, cleanEngram, url, edges)
          markSend(w)
        })
        if (!saved) { leftToOthers.add(engram.id); continue }
        become(outbox, saved)
        marked.add(engram.id)
        body = outbox.body!
      } else if (!marked.has(engram.id)) {
        const saved = await this._editQueuedWrite(engram.id, outbox.idempotency_key, markSend)
        if (!saved) { leftToOthers.add(engram.id); continue }
        become(outbox, saved)
        marked.add(engram.id)
      }

      for (const t of outbox.dropped_edges ?? []) {
        expired_warnings.push(
          `${engram.id}: supersedes ${t}, which lives only in the local store, or which the server already had from somebody else — that edge cannot be `
          + `represented on ${storeEntry.url} and was dropped from the pushed copy. The local record keeps it.`,
        )
      }
      // The last look, right before the send: the look-ups and waits above
      // took time, and a cancel or a private mark made meanwhile counts.
      if (!(await this._outboxRowStillQueued(engram.id, outbox.idempotency_key!, rowsSeen))) { leftToOthers.add(engram.id); continue }
      const last = rowsSeen.leaving.get(engram.id)
      if (last) takeLeaving(engram, last)
      if (staysHere(engram, engram.commitment !== 'draft' || await this._takesDrafts(driver))) {
        holdBack(staysHere(engram) === null ? { skip: 'failed' } : routeFor(engram, outbox) as { skip: 'failed'; warning?: string })
        continue
      }
      try {
        // The same key on every retry of this write.
        admittedWrites.set(engram.id, {
          url: outbox.target_url, scope: outbox.target_scope, key: outbox.idempotency_key!,
        })
        const pushed = await driver.appendAndGetServerId(cleanEngram, { signal: budget, idempotencyKey: outbox.idempotency_key, body })
        upload?.results.set(engram.id, { id: engram.id, outcome: pushed.deduplicated ? (pushed.review_required ? 'already_waiting_for_review' : 'already_on_server') : pushed.review_required ? 'held_for_review' : 'sent', new_id: pushed.id })
        // Remember the mapping so a later engram in this same flush can
        // point at the server id rather than the local one.
        pushedTo.set(engram.id, { url: storeEntry.url!, scope: outbox.target_scope })
        sentText.set(engram.id, textHash(engram.statement))
        if (pushed?.id) {
          localToServer.set(engram.id, pushed.id)
          if (pushed.deduplicated && !pushed.by_key) maybeTheirs.add(engram.id)
          persistedIdMap[engram.id] = { server_id: pushed.id, url: storeEntry.url!, ...(maybeTheirs.has(engram.id) ? { shared: true as const } : {}), at: Date.now() }
          // Also in the seen-on-server record: the id map
          // is capped and lives under cache/, so it can drop this evidence.
          this._noteSeenOnServer([{ id: pushed.id, scope: outbox.target_scope }])
          idMapDirty = true
        }
        // A write success clears the host's failure count for BOTH legs.
        recordWriteOutcome(storeEntry.url!, true, Date.now(), this.remoteHealthStatePath())
        // Success: remove from the local store.
        const idx = engrams.findIndex(e => e.id === engram.id)
        if (idx !== -1) engrams.splice(idx, 1)
        flushed++
        this._appendHistory({
          event: 'engram_created',
          engram_id: engram.id,
          timestamp: this._now().toISOString(),
          // `left`: the row leaves the store, and sync takes that for a recorded removal of this memory.
          data: { routed_to: 'remote', outbox_flush: true, scope: engram.scope, left: { content_hash: computeContentHash(engram.statement), ...(engram.created_at ? { created_at: engram.created_at } : {}) } },
        })
        this._countHeldSent(engram)
      } catch (err) {
        // Cut at the caller's budget. Not a failure of the remote, so
        // the breaker is not fed. Recorded as an attempt so `plur outbox`
        // shows it, and retried on the next flush with the same key.
        // A remote timeout or any other error takes the ordinary failure
        // path below and is retried the same way.
        const failure = classifyRemoteFailure(err)
        // Replaces what the attempt before left: an older 403 must not keep
        // classifying an entry whose last attempt got no answer.
        change(engram, w => recordAttempt(w, failure, now.toISOString(), attemptedTokenFp, storeEntry.url))
        if (mayHaveStored(failure)) unheard.set(engram.id, { url: storeEntry.url!, scope: outbox.target_scope, key: outbox.idempotency_key, text: textHash(engram.statement) })
        if (failure.kind === 'cut') {
          change(engram, w => { w.last_error = 'cut at the flush time budget before the remote answered — retried on the next flush' })
          metadataDirty = true
          deferred++
          logger.warning(`[plur:outbox] ${engram.id}: flush budget ran out mid-push — left queued for retry`)
          continue
        }
        change(engram, w => { w.last_error = (err as Error).message })
        if (failure.status === 429) {
          rateLimited.add(credentialKey(storeEntry))
          expired_warnings.push(`${safeOrigin(storeEntry.url!)}: rate-limited — the rest of its queue waits for the next flush.`)
        }
        // Only evidence that the HOST is down counts toward the breaker both
        // legs share. A refusal, or a 500 on one write's content, neither
        // counts nor resets: counting it would block every scope on the host.
        if (FAILURE_POLICY[failure.kind].breaker) recordWriteOutcome(storeEntry.url!, false, Date.now(), this.remoteHealthStatePath())
        failed++
        logger.warning(`[plur:outbox] retry failed for ${engram.id}: ${(err as Error).message}`)
      }
    }

    // Write back by MERGING into a fresh read, never the array loaded before the network round-trips (that would
    // delete engrams created meanwhile). Only outbox engrams in `pending` are touched, and only the fields the
    // flush changes (outbox metadata, demotion marker, scope/visibility on demotion) — so concurrent feedback,
    // activation, pins or rescopes survive.
    for (const id of demotedIds) {
      if (marked.delete(id)) await this._editQueuedWrite(id, demotedKeys.get(id), unmarkSend)
    }
    // Counted ahead of a send that did not happen: taken back.
    for (const e of pending) {
      if (!marked.has(e.id) || admittedWrites.has(e.id)) continue
      change(e, unmarkSend)
      metadataDirty = true
    }
    if (flushed > 0 || failed > 0 || metadataDirty) {
      const consideredIds = new Set(pending.map(e => e.id).filter(id => !leftToOthers.has(id) || changes.has(id)))
      const retiredAt = new Date().toISOString()
      const survivorsById = new Map(
        engrams.filter(e => consideredIds.has(e.id)).map(e => [e.id, e] as const),
      )
      await this._withStoreLock(this.paths.engrams, async () => {
        const deliveredOwing = new Set<string>()
        const fresh = await this._storeAt(this.paths.engrams).load()
        const merged = fresh
          // Drop the ones this flush successfully pushed (remote now owns them)
          // — but only while the fresh row is STILL queued. A forget() or local
          // rescope that landed during the push cancelled the delivery; the
          // remote accepted it anyway (the POST was already on the wire), so
          // keep the local record and report the stray remote copy.
          .filter(e => {
            if (!(consideredIds.has(e.id) && !survivorsById.has(e.id))) return true
            const dest = pushedTo.get(e.id)
            // A config replacement may authorize a different server for the
            // same queued scope. Acknowledge the admitted write only while its
            // original identity survives; cancellation, rescope and requeue
            // still preserve the fresh row and retire the actual remote copy.
            const admitted = admittedWrites.get(e.id)
            const serverId = localToServer.get(e.id)
            const sent = dest && { ...dest, id: serverId, key: admitted?.key, text: sentText.get(e.id), maybeTheirs: maybeTheirs.has(e.id) }
            if (sent && holdsMarkedRow(e, sent, retiredAt)) {
              expired_warnings.push(`${e.id}: marked private while its text was on the wire. The row stays on this machine, and the copy the server stored is queued for retirement (next flush).`)
              return true
            }
            if (admitted && e.scope === admitted.scope && Plur._stillQueuedFor(e, admitted)
              && (e as any).structured_data._outbox.idempotency_key === admitted.key) {
              const owed = (e as any).structured_data._retireRemote as RetireEntry | undefined
              const left = owed && (retireOutcome.has(e.id) ? settleRemoval(owed, retireOutcome.get(e.id)!.done) : owed)
              if (left) deliveredOwing.add(e.id)
              return !!left
            }
            if (sent && correctsDelivered(e, sent)) {
              expired_warnings.push(`${e.id}: edited while its push was in flight. The server stored the earlier version; the edit is queued as its correction.`)
              return true
            }
            const retargeted = Plur._stillQueued(e)
            // Queue the accepted copy for retirement on the remote
            // (durable, on this kept row); the next flush DELETEs it.
            const queuedRetire = !!(serverId && dest)
              && Plur._queueRetireRemote(e, sent!, retiredAt)
            expired_warnings.push(
              `${e.id}: delivery was ${retargeted ? 'retargeted to another store' : 'cancelled locally (forget/rescope)'} `
              + `while the push was in flight, but the remote accepted it${serverId ? ` as ${serverId}` : ''}. `
              + `The local record is kept${retargeted ? ', still queued for the new store' : ''}; `
              + (queuedRetire || (serverId && (e as any).structured_data?._retireRemote && removalIds((e as any).structured_data._retireRemote).includes(serverId))
                ? `the remote copy is queued for retirement (next flush).`
                : `retire the remote copy there if it should not exist.`),
            )
            return true
          })
          .map(e => {
            if (deliveredOwing.has(e.id)) return withoutContent(e, '(delivered)')
            const survivor = survivorsById.get(e.id)
            if (!survivor) return e
            // The delivery was cancelled while this flush ran (forget
            // stripped `_outbox`, a local rescope dropped it). Copying the
            // snapshot's `_outbox` back would re-queue it; leave the row alone.
            if (!Plur._stillQueued(e)) return e
            const sSd = (survivor as any).structured_data as Record<string, unknown> | undefined
            if (demotedIds.has(e.id)) {
              if ((e as any).structured_data._outbox.idempotency_key !== demotedKeys.get(e.id)) return e
              const { _outbox: _gone, ...rest } = (e as any).structured_data as Record<string, unknown>
              return { ...e, scope: 'local', visibility: 'private', structured_data: { ...rest, _demoted: sSd?._demoted } } as Engram
            }
            // The entry on disk is the current one: another flush, an edit or a
            // retarget may have changed it. This flush's changes are added to it,
            // and only to the write (the key) they were about: they never bring an
            // old key or an old count back.
            const ob = structuredClone((e as any).structured_data._outbox) as OutboxEntry
            for (const c of changes.get(e.id) ?? []) if (ob.idempotency_key === c.key) c.apply(ob)
            return { ...e, structured_data: { ...(e as any).structured_data, _outbox: ob } } as Engram
          })
          .map(e => {
            const lost = unheard.get(e.id)
            const row = { ...e }
            return lost && withdrawUnheard(row, lost, retiredAt) ? row : e
          })
          // Apply the removal outcomes to what is still to be removed.
          .map(e => {
            const r = retireOutcome.get(e.id)
            const cur = (e as any).structured_data?._retireRemote as RetireEntry | undefined
            if (!r || !cur) return e
            const { _retireRemote: _cur, ...fSd } = (e as any).structured_data as Record<string, unknown>
            const left = settleRemoval(structuredClone(cur), r.done)
            if (left && sameServer(left.target_url, cur.target_url) && left.target_scope === cur.target_scope) r.note(left)
            if (left) fSd._retireRemote = left
            return { ...e, structured_data: Object.keys(fSd).length > 0 ? fSd : undefined } as Engram
          })
        // The dropped engrams are the ones the remote accepted — a deliberate
        // handoff, not a loss (for the shrink guard).
        await this._writeEngrams(this.paths.engrams, merged, { allowShrink: true })
      }, { retryIfLost: true })
      await this._syncIndex()
    }

    // Persist the id map LAST, and only if something was pushed. Writing it
    // before the store write-back would leave a mapping for an engram whose
    // local removal had not landed; writing it unconditionally would rewrite
    // the file on every no-op flush.
    // Over a fresh read: a save's own push may have recorded one meanwhile.
    if (idMapDirty) this._writeOutboxIdMap({ ...this._readOutboxIdMap(), ...persistedIdMap })

    return { flushed, failed, deferred, held, skipped, expired_warnings }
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

  _wireSupersedes(engram: Engram, url: string, rows: readonly Engram[], opts: { idMap?: ReturnType<OutboxMethods['_readOutboxIdMap']>; keepUnknown?: boolean; serverKnows?: string[] } = {}): WireEdges {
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
        // The server had that memory from somebody else: never replaced by a correction of ours.
        if (known.shared) dropped.push(t)
        else ids.push(known.server_id)
        continue
      }
      // Rows of other stores and packs are not this machine's own.
      const row = rows.find(e => e.id === t && (e as any)._storeScope === undefined && !(e as any)._pack)
      if (row && Plur._stillQueued(row)) return { ids, dropped, kept, waits_for: t }
      // The caller may mean the server's engram with that id.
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
      if (!Plur._stillQueued(row) || row.structured_data._outbox.idempotency_key !== key) return null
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
        const write = Plur._stillQueued(e) ? (e as any).structured_data._outbox as QueuedWrite : undefined
        return write?.target_scope === scope && !sameServer(write.target_url, url)
      })
      for (const e of stranded) (e as any).structured_data._outbox.store_changed = true
      await this._updateEngrams(corpus, stranded)
      return stranded.length
    })
  },

  async _persistMissingOutboxKeys(pending: Engram[], seen?: RowsSeen): Promise<Set<string>> {
    /** A first body that needs nothing from the server or from this flush, so all of them take one write. */
    const bodyUrl = (e: Engram): string | undefined => {
      const ob = (e as any).structured_data?._outbox as QueuedWrite
      return ob.body || ob.unsettled?.length || (e as any).relations?.supersedes?.length ? undefined : this._writableStoreFor(ob.target_scope)?.url
    }
    /** A send is counted on disk before it is made, a retry like a first attempt. All of them take one write. */
    const marked = new Set<string>()
    const sendable = (e: Engram): boolean => {
      const ob = (e as any).structured_data?._outbox as QueuedWrite
      return sendsSameBody(ob, e, this._writableStoreFor(ob.target_scope)?.url)
    }
    const touched = pending.filter(e => !(e as any).structured_data?._outbox?.idempotency_key || bodyUrl(e) !== undefined || sendable(e))
    if (touched.length === 0) return marked
    try {
      await this._withStoreLock(this.paths.engrams, async () => {
        marked.clear()
        const fresh = await this._loadTargeted(touched.map(e => e.id))
        const changed: Engram[] = []
        for (const row of fresh) {
          const ob = (row as any).structured_data?._outbox as QueuedWrite | undefined
          const mine = touched.find(e => e.id === row.id) as any
          if (!ob || !mine || row.status === 'retired') continue
          const had = mine.structured_data._outbox.idempotency_key
          // Another writer's newer version is left to a later flush.
          if (had !== undefined && had !== ob.idempotency_key) continue
          ob.idempotency_key ??= randomUUID()
          const url = bodyUrl(row)
          if (url !== undefined) freezeBody(ob, row, url, { ids: [], dropped: [], kept: [] })
          if (sendable(row)) { markSend(ob); marked.add(row.id) }
          changed.push(row)
          mine.structured_data._outbox = structuredClone(ob)
        }
        await this._updateEngrams(fresh, changed)
        // What was just written is what is on disk: no need to read it again.
        const stamp = this._engramsFileStamp()
        if (seen && stamp !== undefined) { noteRows(seen, fresh); seen.stamp = stamp }
      }, { retryIfLost: true })
    } catch (err) {
      marked.clear()
      // A key or body that was not saved is not used.
      for (const e of touched) delete (e as any).structured_data._outbox.idempotency_key
      logger.warning(`[plur:outbox] could not save idempotency keys for ${touched.length} queued write(s): ${(err as Error).message}`)
    }
    return marked
  },
}
