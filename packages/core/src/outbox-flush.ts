/**
 * Outbox batch inspection, selection, routing, retire pass, flush pass, and
 * merge-back. Single-entry push / cancel-to-retire reconciliation lives in
 * `outbox-push.ts` so `learn()` and `flushOutbox()` share one state machine.
 */
import { randomUUID } from 'crypto'
import { computeContentHash } from './content-hash.js'
import type { Plur } from './index.js'
import { logger } from './logger.js'
import type { OwnerConfirmedOption } from './locked.js'
import { staysHere, takeLeaving } from './may-leave.js'
import { editMoves, hasWithdrawnMove, interruptedMoves, readMoves } from './move-record.js'
import {
  classifyOutboxFailure,
  credentialChanged,
  OUTBOX_CLAIM_ERROR_PREFIX,
  recordedFailureKind,
  type OutboxState,
} from './outbox-health.js'
import { orderBySupersedes } from './outbox-order.js'
import {
  noteRows,
  reconcileDeliveredRow,
  stillQueued,
  type AdmittedWriteIdentity,
  type RowsSeen,
} from './outbox-push.js'
import {
  addressCorrected,
  correctAlso,
  freezeBody,
  frozenBody,
  hasOpenSends,
  markSend,
  openSends,
  recordAttempt,
  removalIds,
  reviseWrite,
  sameServer,
  sameServerCorrected,
  sendsSameBody,
  settleRemoval,
  textHash,
  unmarkSend,
  withdrawHeld,
  withdrawUnheard,
  withoutContent,
  type QueuedWrite,
  type Removal,
} from './outbox-write.js'
import { READERS_STAY_REASON } from './readers.js'
import { classifyRemoteFailure, FAILURE_POLICY, mayHaveStored, perWriteBackoffMs, recordFailure, type FailureRecord } from './remote-failure.js'
import { isRemoteOnlyQueued } from './remote-only-rows.js'
import { isHostInCooldown, recordWriteOutcome, tokenHealthKey } from './remote-recall.js'
import type { StoreEntry } from './schemas/config.js'
import type { Engram } from './schemas/engram.js'
import { plurCommand } from './shell.js'
import { resolveScopeTarget } from './store-resolver.js'
import { normalizeEndpointUrl, safeOrigin } from './store/remote-store.js'
import type { UploadLocalResult } from './types.js'
import { STORED_PRIVATE_REASON } from './visibility.js'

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

export async function listOutboxEntries(plur: Plur): Promise<OutboxListEntry[]> {
  const engrams = await plur._loadCached(plur.paths.engrams)
  const now = Date.now()
  const out: OutboxListEntry[] = []
  type Entry = {
    target_scope?: string; queued_at?: string; attempt_count?: number; last_error?: string
    last_attempt?: string; last_token_fp?: string; target_url?: string
  } & FailureRecord
  const idMap = plur._readOutboxIdMap()
  const cooldownOf = (scope: string): number | undefined => {
    const store = plur._writableStoreFor(scope)
    if (!store?.url) return undefined
    const c = isHostInCooldown(store.url, now, plur.remoteHealthStatePath(), store.token)
    return c.inCooldown ? c.until : undefined
  }
  const toEntry = (id: string, kind: 'push' | 'retire', ob: Entry): OutboxListEntry => {
    const queued_at = typeof ob.queued_at === 'string' ? ob.queued_at : ''
    const queuedMs = queued_at ? Date.parse(queued_at) : NaN
    const target_scope = ob.target_scope ?? '(unknown)'
    const last_status = typeof ob.last_status === 'number' ? ob.last_status : undefined
    let verdict = classifyOutboxFailure({
      host: plur._remedyHost,
      last_status,
      last_failure: ob.last_failure,
      write_failures: ob.write_failures,
      last_error: ob.last_error,
      has_store: plur._hasWritableStoreFor(target_scope),
      scope: target_scope,
    })
    const attempted = (ob.attempt_count ?? 0) > 0 && ob.last_attempt ? ob.last_attempt : undefined
    const cooldown = cooldownOf(target_scope)
    const failure = recordedFailureKind(ob)
    const token = plur._writableStoreFor(target_scope)?.token
    if (verdict.state === 'needs_action' && plur._hasWritableStoreFor(target_scope)
      && failure !== undefined && FAILURE_POLICY[failure].reason_code === 'auth_rejected'
      && credentialChanged(ob.last_token_fp, token ? tokenHealthKey(token) : undefined)) {
      verdict = {
        state: 'retrying',
        reason: `the refusal${last_status !== undefined ? ` (${last_status})` : ''} is from before the current key, and it has not been sent with the current one`
          + (cooldown !== undefined ? ': the host is cooling down after failed requests' : ''),
        next_step: cooldown !== undefined ? 'wait for the cool-down to end; the next flush sends it' : 'the next flush sends it',
      }
    }
    const waits = (ob as Partial<QueuedWrite>).waits_for
    if (waits !== undefined && verdict.state === 'retrying' && !idMap[waits] && !engrams.some(e => e.id === waits)) {
      verdict = {
        state: 'needs_action',
        reason: `it corrects ${waits}, which is no longer on this machine and has no known copy on the server`,
        next_step: 'save it again as a new memory, then drop this one with `plur forget <id>`',
      }
    }
    const store = plur._writableStoreFor(target_scope)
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
    const nextRetry = verdict.state === 'needs_action' ? plur._needsActionRetryAt(ob) : undefined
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
      age_days: Number.isFinite(queuedMs) ? Math.floor((now - queuedMs) / 86_400_000) : 0,
    }
  }

  for (const e of engrams) {
    const sd = (e as any).structured_data as { _outbox?: Entry; _retireRemote?: Entry } | undefined
    const claimUntil = sd ? plur._outboxClaimUntil(e.id, now) : undefined
    const leased = claimUntil ? { leased_until: claimUntil } : {}
    if (sd?._outbox && e.status !== 'retired') {
      const entry = toEntry(e.id, 'push', sd._outbox)
      const stays = staysHere(e, e.commitment !== 'draft' || plur._draftsKnownTaken(entry.target_scope))
      if (stays?.why === 'readers') {
        out.push({ ...entry, ...leased, state: 'needs_action' as const, reason: stays.reason, next_step: 'keep it here, or drop it with `plur forget <id>`' })
      } else if (stays?.why === 'private') {
        const { next_retry_at: _never, ...rest } = entry
        out.push({
          ...rest, ...leased, state: 'needs_action' as const,
          reason: STORED_PRIVATE_REASON,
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
    if (sd?._retireRemote) {
      const maybe = (sd._retireRemote as Partial<Removal>).maybe_ids
      out.push({
        ...toEntry(e.id, 'retire', sd._retireRemote),
        ...leased,
        ...(maybe?.length ? {
          state: 'needs_action' as const,
          reason: `${maybe.join(', ')} on the server has the text that was withdrawn here, and the server does not say who sent it`,
          next_step: 'if it is yours, retire it on the server, then `plur outbox --flush`; if it is not, `plur outbox --dismiss <id>` in a terminal',
        } : {}),
      })
    }
  }

  const interrupted = plur._remoteOnly ? [] : interruptedMoves(plur.paths.root, engrams)
  for (const { id, row, send } of interrupted) {
    const alike = interrupted
      .filter(x => x.row && x.send.scope === send.scope && x.send.keep === send.keep && x.send.opted === send.opted)
      .slice(0, 20)
      .map(x => x.id)
    const command = plurCommand(
      ['rescope', ...alike, '--to', { scope: send.scope }, ...(send.keep ? ['--keep-local'] : []), ...(send.opted ? ['--include-private'] : [])],
      { store: plur.paths.root },
    )
    const queuedMs = Date.parse(send.at ?? '')
    out.push({
      id,
      kind: 'move' as const,
      target_scope: send.scope,
      queued_at: send.at ?? '',
      attempt_count: 1,
      state: 'needs_action' as const,
      reason: `the move to ${send.scope} was interrupted, ${row ? 'so the memory may be there as well as here' : 'and the memory is gone from this machine; a copy may be there'}`,
      next_step: !row
        ? `keep the copy on the server with \`plur outbox --dismiss ${id}\` in a terminal, or remove it with \`plur forget ${id}\``
        : command ? `run it again to settle it: \`${command}\`` : 'run the same move again with `plur rescope <id> --to <scope>`',
      age_days: Number.isFinite(queuedMs) ? Math.max(0, Math.floor((now - queuedMs) / 86_400_000)) : 0,
    })
  }

  // Propagate waits_for needs_action state transitively.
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
}

export async function pendingRemovalEntry(plur: Plur, id: string): Promise<PendingRemovalInfo | null> {
  const row = (await plur._loadCached(plur.paths.engrams)).find(e => e.id === id)
  const sends = row || plur._remoteOnly ? [] : readMoves(plur.paths.root)[id] ?? []
  if (sends.length > 0) {
    const rows = []
    for (const m of sends) {
      const s = (plur.config.stores ?? []).find(x => x.url && x.scope === m.scope && sameServerCorrected(m.url, x.url))
      const driver = s && plur._getRemoteDriver({ url: s.url!, token: s.token, scope: s.scope })
      const found = await driver?.findWrites([m]).catch(() => null)
      for (const rid of [...found?.ours ?? [], ...found?.maybe ?? []]) {
        rows.push({ id: rid, statement: (await driver!.getById(rid).catch(() => null))?.statement })
      }
    }
    return {
      scope: [...new Set(sends.map(m => m.scope))].join(', '),
      server: [...new Set(sends.map(m => safeOrigin(m.url)))].join(', '),
      rows,
      moved: true,
    }
  }
  const entry = (row as any)?.structured_data?._retireRemote as Removal | undefined
  if (!entry?.maybe_ids?.length) return null
  const s = (plur.config.stores ?? []).find(x => x.url && x.scope === entry.target_scope && sameServerCorrected(entry.target_url, x.url))
  const driver = s && plur._getRemoteDriver({ url: s.url!, token: s.token, scope: s.scope })
  const rows = []
  for (const rid of entry.maybe_ids) {
    rows.push({ id: rid, statement: (await driver?.getById(rid).catch(() => null))?.statement })
  }
  return { scope: entry.target_scope, server: safeOrigin(entry.target_url), rows }
}

export async function dismissRemovalEntry(plur: Plur, id: string, options?: OwnerConfirmedOption): Promise<string[]> {
  plur._assertWritable()
  if (options?.ownerConfirmed !== true) {
    throw new Error('Dismissing a pending removal is the owner\'s decision: run `plur outbox --dismiss <id>` in a terminal.')
  }
  const dismissed = await plur._withStoreLock(plur.paths.engrams, async () => {
    const corpus = await plur._primaryStore.load()
    const row = corpus.find(e => e.id === id) as any
    const sends = row || plur._remoteOnly ? [] : readMoves(plur.paths.root)[id] ?? []
    if (sends.length > 0) {
      editMoves(plur.paths.root, m => { delete m[id] })
      return { ids: [] as string[], scope: sends[0].scope }
    }
    const entry = row?.structured_data?._retireRemote as Removal | undefined
    if (!entry?.maybe_ids?.length) throw new Error(`${id} has no removal that waits for a decision.`)
    const { maybe_ids, ...rest } = entry
    const { _retireRemote: _was, ...sd } = row.structured_data
    const left = settleRemoval(rest, { ids: [], keys: (entry.sends ?? []).map(x => x.key) })
    row.structured_data = { ...sd, ...(left ? { _retireRemote: left } : {}) }
    await plur._updateEngrams(corpus, [row])
    return { ids: maybe_ids, scope: entry.target_scope }
  })
  plur._appendHistory({
    event: 'removal_dismissed',
    engram_id: id,
    timestamp: plur._now().toISOString(),
    data: { server_ids: dismissed.ids, scope: dismissed.scope },
  })
  return dismissed.ids
}

export async function persistMissingOutboxKeys(
  plur: Plur,
  pending: Engram[],
  seen?: RowsSeen,
): Promise<Set<string>> {
  const bodyUrl = (e: Engram): string | undefined => {
    const ob = (e as any).structured_data?._outbox as QueuedWrite
    return ob.body || ob.unsettled?.length || (e as any).relations?.supersedes?.length
      ? undefined
      : plur._writableStoreFor(ob.target_scope)?.url
  }
  const marked = new Set<string>()
  const sendable = (e: Engram): boolean => {
    const ob = (e as any).structured_data?._outbox as QueuedWrite
    return sendsSameBody(ob, e, plur._writableStoreFor(ob.target_scope)?.url)
  }
  const touched = pending.filter(e => !(e as any).structured_data?._outbox?.idempotency_key || bodyUrl(e) !== undefined || sendable(e))
  if (touched.length === 0) return marked
  try {
    await plur._withStoreLock(plur.paths.engrams, async () => {
      marked.clear()
      const fresh = await plur._loadTargeted(touched.map(e => e.id))
      const changed: Engram[] = []
      for (const row of fresh) {
        const ob = (row as any).structured_data?._outbox as QueuedWrite | undefined
        const mine = touched.find(e => e.id === row.id) as any
        if (!ob || !mine || row.status === 'retired') continue
        const had = mine.structured_data._outbox.idempotency_key
        if (had !== undefined && had !== ob.idempotency_key) continue
        ob.idempotency_key ??= randomUUID()
        const url = bodyUrl(row)
        if (url !== undefined) freezeBody(ob, row, url, { ids: [], dropped: [], kept: [] })
        if (sendable(row)) { markSend(ob); marked.add(row.id) }
        changed.push(row)
        mine.structured_data._outbox = structuredClone(ob)
      }
      await plur._updateEngrams(fresh, changed)
      const stamp = plur._engramsFileStamp()
      if (seen && stamp !== undefined) { noteRows(seen, fresh); seen.stamp = stamp }
    }, { retryIfLost: true })
  } catch (err) {
    marked.clear()
    for (const e of touched) delete (e as any).structured_data._outbox.idempotency_key
    logger.warning(`[plur:outbox] could not save idempotency keys for ${touched.length} queued write(s): ${(err as Error).message}`)
  }
  return marked
}

/**
 * Full outbox flush pipeline: batch selection, retire pass, push pass, and
 * locked merge-back against fresh disk state via `reconcileDeliveredRow`.
 */
/**
 * Run the claimed outbox flush pass: never posts a row without its idempotency
 * key already saved, holds remote-only saves rather than demoting them, and
 * merges back into a fresh read so concurrent changes survive.
 */
export async function flushOutboxClaimed(
  plur: Plur,
  claimed: Set<string>,
  budget: AbortSignal,
  force: boolean,
  startBudget: () => void,
  entryClaims: Set<string>,
  upload?: { ids: Set<string>; results: Map<string, UploadLocalResult> },
): Promise<FlushOutboxResult> {
  plur.reloadConfigIfChanged()
  let flushed = 0
  let failed = 0
  let deferred = 0
  let held = 0
  let skipped = 0
  let metadataDirty = false
  const cooldownSkippedHosts = new Set<string>()
  const rateLimited = new Set<string>()
  const credentialKey = (s: StoreEntry): string => `${normalizeEndpointUrl(s.url!)}\u0000${s.token ?? ''}`
  const expired_warnings: string[] = []
  const TTL_MS = 7 * 24 * 60 * 60 * 1000
  let now = new Date()
  type OutboxEntry = QueuedWrite
  type RetireEntry = Removal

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
    const retryAt = verdict.state === 'needs_action' ? plur._needsActionRetryAt(outbox)
      : FAILURE_POLICY[kind].perWrite ? Date.parse(outbox.last_attempt) + perWriteBackoffMs(outbox.write_failures ?? 0) : undefined
    return retryAt !== undefined && retryAt > now.getTime()
  }

  const warnIfOld = (engram: Engram, outbox: OutboxEntry): void => {
    const ageMs = now.getTime() - new Date(outbox.queued_at).getTime()
    if (ageMs > TTL_MS) {
      expired_warnings.push(
        `${engram.id} queued ${outbox.queued_at} (${Math.floor(ageMs / 86400000)}d ago) — consider manual resolution`,
      )
    }
  }

  // A queued row whose scope no longer matches its target is held, never delivered to another store.
  const routeFor = (engram: Engram, outbox: OutboxEntry):
    { storeEntry: StoreEntry } | { skip: 'failed' | 'skipped'; warning?: string } => {
    const stays = staysHere(engram)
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
    if (engram.scope !== outbox.target_scope) {
      return {
        skip: 'failed',
        warning: `${engram.id}: NOT pushed — its scope is now "${engram.scope}" but it was queued for `
          + `"${outbox.target_scope}". Rescope it (to "${outbox.target_scope}" to deliver, or to a local `
          + `scope to cancel the delivery).`,
      }
    }
    // A queued save whose scope two servers now claim is held, never pushed to whichever is listed first.
    const target = resolveScopeTarget(outbox.target_scope, plur.config.stores ?? [])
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
    // Outbox entries never store a token; the driver is resolved from current config at flush time.
    const storeEntry = plur._writableStoreFor(outbox.target_scope)
    if (!storeEntry) {
      return { skip: 'failed', warning: `${engram.id}: no matching remote store for scope ${outbox.target_scope}` }
    }
    if (outbox.store_changed && !sameServerCorrected(outbox.target_url, storeEntry.url!)) {
      return { skip: 'failed', warning: `${engram.id}: NOT pushed — it was queued for another server than the one "${outbox.target_scope}" now belongs to` }
    }
    if (!force && !upload && plur._withholdsServer(storeEntry.url!)) {
      return { skip: 'skipped', warning: `${storeEntry.url}: skipped — this folder is not one its server is contacted from (it does not list this repository, or the folder's .plur.yaml is not trusted). Queued engrams stay queued; \`plur outbox --flush\` sends them now.` }
    }
    const healthPath = plur.remoteHealthStatePath()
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

  const retireStoreFor = (entry: RetireEntry): StoreEntry | undefined => (plur.config.stores ?? []).find(
    s => s.url && s.scope === entry.target_scope && sameServerCorrected(entry.target_url, s.url),
  )

  const changes = new Map<string, Array<{ key: string | undefined; apply: (w: OutboxEntry) => void }>>()
  const change = (e: Engram, apply: (w: OutboxEntry) => void): void => {
    const ob = (e as any).structured_data._outbox as OutboxEntry
    changes.set(e.id, [...(changes.get(e.id) ?? []), { key: ob.idempotency_key, apply }])
    apply(ob)
  }
  const become = (ob: OutboxEntry, next: OutboxEntry): void => {
    for (const k of Object.keys(ob)) delete (ob as unknown as Record<string, unknown>)[k]
    Object.assign(ob, next)
  }

  const rowsSeen: RowsSeen = { stamp: plur._engramsFileStamp(), keys: new Map(), leaving: new Map() }
  let engrams: Engram[] = await plur._primaryStore.load()
  if (plur._queuedStore?.hasLegacyQueue) {
    await plur._withStoreLock(plur.paths.engrams, () => plur._moveLegacyQueue())
    rowsSeen.stamp = plur._engramsFileStamp()
    engrams = await plur._primaryStore.load()
  }

  const withdrawn = (e: Engram): boolean => stillQueued(e) && staysHere(e) !== null && hasOpenSends((e as any).structured_data._outbox)
  const moves = readMoves(plur.paths.root)
  if (engrams.some(withdrawn) || hasWithdrawnMove(moves, engrams)) {
    await plur._withStoreLock(plur.paths.engrams, async () => {
      const corpus = await plur._primaryStore.load()
      const at = plur._now().toISOString()
      const changed = corpus.filter(e => (withdrawn(e) && withdrawHeld((e as any).structured_data, at)) || hasWithdrawnMove(moves, [e]))
      await plur._updateEngrams(corpus, changed)
    }, { retryIfLost: true })
    rowsSeen.stamp = plur._engramsFileStamp()
    engrams = await plur._primaryStore.load()
  }
  noteRows(rowsSeen, engrams)
  now = new Date()

  const free = (e: Engram) => !plur._outboxInFlight.has(e.id)
  // The flush never pushes a retired memory, even when its outbox marker is still present.
  const pending: Engram[] = engrams.filter(e => {
    if (upload && !upload.ids.has(e.id)) return false
    if (!stillQueued(e) || !free(e)) return false
    if ((e as any).structured_data._retireRemote) return true
    const outbox = (e as any).structured_data._outbox as OutboxEntry
    const route = routeFor(e, outbox)
    if ('storeEntry' in route) {
      if (!heldBack(outbox, route.storeEntry)) return true
      held++
      return false
    }
    warnIfOld(e, outbox)
    holdBack(route)
    return false
  })
  for (const e of pending) { plur._outboxInFlight.add(e.id); claimed.add(e.id) }

  const pendingClaimed = new Set(pending.map(e => e.id))
  const retiring: Engram[] = engrams.filter(e => {
    if (upload && !upload.ids.has(e.id)) return false
    const entry = (e as any).structured_data?._retireRemote as RetireEntry | undefined
    if (!entry || !(pendingClaimed.has(e.id) || free(e))) return false
    if (retireStoreFor(entry)) return true
    expired_warnings.push(
      `${e.id}: remote copy ${entry.server_id} is queued for retirement on "${entry.target_scope}", `
      + `but no store with that url and scope is configured — still queued.`,
    )
    failed++
    return false
  })
  for (const e of retiring) { plur._outboxInFlight.add(e.id); claimed.add(e.id) }

  if (pending.length === 0 && retiring.length === 0) {
    return { flushed, failed, deferred, held, skipped, expired_warnings }
  }

  const marked = await plur._persistMissingOutboxKeys(pending, rowsSeen)
  startBudget()

  const supersedesTargets = (e: Engram): string[] => {
    const rel = (e as any).relations?.supersedes
    return Array.isArray(rel) ? rel.filter((x: unknown): x is string => typeof x === 'string') : []
  }
  const ordered = orderBySupersedes(pending, supersedesTargets)
  pending.length = 0
  pending.push(...ordered)

  const persistedIdMap = plur._readOutboxIdMap()
  const localToServer = new Map<string, string>()
  let idMapDirty = false
  const demotedIds = new Set<string>()
  const demotedKeys = new Map<string, string | undefined>()
  // A queued row that another writer delivered or re-queued during this flush is left out, so a stale snapshot is never written over it.
  const leftToOthers = new Set<string>()

  // Retire pass
  const retireOutcome = new Map<string, { done: { ids: string[]; keys: string[] }; note: (r: RetireEntry) => void }>()
  for (const row of retiring) {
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
    if (!force && plur._withholdsServer(storeEntry.url!)) { deferred++; continue }
    const driver = plur._getRemoteDriver({ url: storeEntry.url!, token: storeEntry.token, scope: storeEntry.scope })
    const done: { ids: string[]; keys: string[] } = { ids: [], keys: [] }
    let maybe: string[] = []
    let removed = false
    const remove = async (id: string): Promise<void> => {
      await driver.removeIdempotent(id)
      removed = true
      plur._appendHistory({
        event: 'engram_retired',
        engram_id: row.id,
        timestamp: plur._now().toISOString(),
        data: { reason: 'withdrawn locally after it was sent', routed_to: 'remote', scope: entry.target_scope, server_id: id, outbox_flush: true },
      })
    }
    try {
      for (const id of removalIds(entry)) { await remove(id); done.ids.push(id) }
      if (entry.sends?.length) {
        if (plur._outboxClaimUntil(row.id, Date.now())) {
          retireOutcome.set(row.id, { done, note: () => {} })
          if (removed) metadataDirty = true
          deferred++
          continue
        }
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

  // Push pass
  const pushedTo = new Map<string, { url: string; scope: string }>()
  const maybeTheirs = new Set<string>()
  const sentText = new Map<string, string>()
  const unheard = new Map<string, Parameters<typeof withdrawUnheard>[1]>()
  const admittedWrites = new Map<string, AdmittedWriteIdentity>()

  for (const engram of pending) {
    if (budget.aborted) { deferred++; continue }
    const outbox = (engram as any).structured_data._outbox as OutboxEntry

    if (!outbox.idempotency_key) {
      expired_warnings.push(`${engram.id}: its idempotency key could not be saved — left for the next flush`)
      deferred++
      continue
    }

    const claim = plur._claimOutboxEntry(engram.id, () => outbox.idempotency_key!)
    if (claim.status === 'busy') {
      if (claim.error) {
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

    if (!(await plur._outboxRowStillQueued(engram.id, outbox.idempotency_key, rowsSeen))) {
      leftToOthers.add(engram.id)
      continue
    }
    const current = rowsSeen.writes?.get(engram.id)
    if (current && current !== outbox) become(outbox, structuredClone(current))
    const asNow = rowsSeen.leaving.get(engram.id)
    if (asNow) takeLeaving(engram, asNow)

    const owedRetire = (engram as any).structured_data._retireRemote as RetireEntry | undefined
    if (owedRetire) {
      const outcome = retireOutcome.get(engram.id)
      const left = outcome ? settleRemoval(owedRetire, outcome.done) : owedRetire
      let owes = false
      for (let x = left; x; x = x.then) {
        if (x.target_scope === outbox.target_scope && sameServer(x.target_url, outbox.target_url)) owes = true
      }
      if (owes) {
        expired_warnings.push(
          `${engram.id}: NOT pushed yet — its earlier remote copy ${removalIds(owedRetire).join(', ')} must be retired `
          + `first (still queued; the next flush retries both).`,
        )
        failed++
        continue
      }
    }

    plur.reloadConfigIfChanged()
    warnIfOld(engram, outbox)
    const route = routeFor(engram, outbox)
    if (!('storeEntry' in route)) { holdBack(route); continue }
    const { storeEntry } = route
    if (heldBack(outbox, storeEntry)) { held++; continue }
    const attemptedTokenFp = storeEntry.token ? tokenHealthKey(storeEntry.token) : undefined

    const driver = plur._getRemoteDriver({ url: storeEntry.url!, token: storeEntry.token, scope: storeEntry.scope })
    if (staysHere(engram, engram.commitment !== 'draft' || await plur._takesDrafts(driver))) {
      expired_warnings.push(`${engram.id}: NOT pushed — it is a draft waiting for review, and ${safeOrigin(storeEntry.url!)} does not take drafts. Approve it and it is sent.`)
      held++
      continue
    }

    const cleanEngram = { ...engram } as any
    const sd = { ...(cleanEngram.structured_data ?? {}) }
    delete sd._outbox
    if (Object.keys(sd).length === 0) delete cleanEngram.structured_data
    else cleanEngram.structured_data = sd

    const fields = plur._engramContextFields(cleanEngram as Engram)
    const scanText = fields ? `${cleanEngram.statement}\n${JSON.stringify(fields)}` : cleanEngram.statement
    const offending = plur._offendingHitsForScope(scanText, outbox.target_scope)

    if (isRemoteOnlyQueued(engram) && !plur._isDeliverableTeamScope(outbox.target_scope)) {
      const why = `held: "${outbox.target_scope}" is not a team scope served by a writable team store; ` +
        'a save from a remote-only folder is never sent elsewhere or kept locally — forget it, or add the team store'
      change(engram, w => { w.last_attempt = now.toISOString(); w.last_error = why })
      metadataDirty = true
      expired_warnings.push(`${engram.id}: remote-only save held — "${outbox.target_scope}" is not a deliverable team scope`)
      failed++
      continue
    }
    if (offending.length > 0 && isRemoteOnlyQueued(engram)) {
      // A save from a remote-only folder whose content the target scope forbids is never demoted to a local row.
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
      expired_warnings.push(`${engram.id}: sensitive content (${patterns}) now forbidden by scope ${outbox.target_scope}'s policy — demoted to local/private, not pushed`)
      logger.warning(`[plur:outbox] ${engram.id} held back from "${outbox.target_scope}" — policy tightened since queue-time; demoted to local/private (${patterns}).`)
      failed++
      continue
    }

    let body = frozenBody(outbox, cleanEngram, storeEntry.url!)
    if (body !== undefined) {
      const kept = JSON.parse(body) as Engram
      if (plur._offendingHitsForScope(`${kept.statement}\n${JSON.stringify(plur._engramContextFields(kept) ?? {})}`, outbox.target_scope).length > 0) {
        body = undefined
      }
    }
    if (body === undefined) {
      const changedContent = !!outbox.body && sameServer(outbox.body_url ?? '', storeEntry.url!)
      const open = changedContent ? openSends(outbox).keys : outbox.unsettled ?? []
      let ours: string[] = []
      if (open.length > 0) {
        try {
          const found = await driver.findWrites(open)
          ours = found.ours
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
          if (FAILURE_POLICY[failure.kind].breaker) recordWriteOutcome(storeEntry.url!, false, Date.now(), plur.remoteHealthStatePath())
          failed++
          continue
        }
      }
      // A queued correction whose superseded target cannot be resolved is refused rather than pushed as a half-record.
      const edges = plur._wireSupersedes(cleanEngram as Engram, storeEntry.url!, engrams, { idMap: persistedIdMap, serverKnows: outbox.server_edges })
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
      const saved = await plur._editQueuedWrite(engram.id, outbox.idempotency_key, w => {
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
      const saved = await plur._editQueuedWrite(engram.id, outbox.idempotency_key, markSend)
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
    if (!(await plur._outboxRowStillQueued(engram.id, outbox.idempotency_key!, rowsSeen))) { leftToOthers.add(engram.id); continue }
    const last = rowsSeen.leaving.get(engram.id)
    if (last) takeLeaving(engram, last)
    if (staysHere(engram, engram.commitment !== 'draft' || await plur._takesDrafts(driver))) {
      holdBack(staysHere(engram) === null ? { skip: 'failed' } : routeFor(engram, outbox) as { skip: 'failed'; warning?: string })
      continue
    }

    try {
      admittedWrites.set(engram.id, { url: outbox.target_url, scope: outbox.target_scope, key: outbox.idempotency_key! })
      const pushed = await driver.appendAndGetServerId(cleanEngram, { signal: budget, idempotencyKey: outbox.idempotency_key, body })
      upload?.results.set(engram.id, {
        id: engram.id,
        outcome: pushed.deduplicated
          ? (pushed.review_required ? 'already_waiting_for_review' : 'already_on_server')
          : pushed.review_required ? 'held_for_review' : 'sent',
        new_id: pushed.id,
      })
      pushedTo.set(engram.id, { url: storeEntry.url!, scope: outbox.target_scope })
      sentText.set(engram.id, textHash(engram.statement))
      if (pushed?.id) {
        localToServer.set(engram.id, pushed.id)
        if (pushed.deduplicated && !pushed.by_key) maybeTheirs.add(engram.id)
        persistedIdMap[engram.id] = { server_id: pushed.id, url: storeEntry.url!, ...(maybeTheirs.has(engram.id) ? { shared: true as const } : {}), at: Date.now() }
        plur._noteSeenOnServer([{ id: pushed.id, scope: outbox.target_scope }])
        idMapDirty = true
      }
      recordWriteOutcome(storeEntry.url!, true, Date.now(), plur.remoteHealthStatePath())
      const idx = engrams.findIndex(e => e.id === engram.id)
      if (idx !== -1) engrams.splice(idx, 1)
      flushed++
      plur._appendHistory({
        event: 'engram_created',
        engram_id: engram.id,
        timestamp: plur._now().toISOString(),
        data: { routed_to: 'remote', outbox_flush: true, scope: engram.scope, left: { content_hash: computeContentHash(engram.statement), ...(engram.created_at ? { created_at: engram.created_at } : {}) } },
      })
      plur._countHeldSent(engram)
    } catch (err) {
      const failure = classifyRemoteFailure(err)
      change(engram, w => recordAttempt(w, failure, now.toISOString(), attemptedTokenFp, storeEntry.url))
      if (mayHaveStored(failure)) {
        unheard.set(engram.id, { url: storeEntry.url!, scope: outbox.target_scope, key: outbox.idempotency_key, text: textHash(engram.statement) })
      }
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
      if (FAILURE_POLICY[failure.kind].breaker) recordWriteOutcome(storeEntry.url!, false, Date.now(), plur.remoteHealthStatePath())
      failed++
      logger.warning(`[plur:outbox] retry failed for ${engram.id}: ${(err as Error).message}`)
    }
  }

  // Merge-back under the store lock
  for (const id of demotedIds) {
    if (marked.delete(id)) await plur._editQueuedWrite(id, demotedKeys.get(id), unmarkSend)
  }
  for (const e of pending) {
    if (!marked.has(e.id) || admittedWrites.has(e.id)) continue
    change(e, unmarkSend)
    metadataDirty = true
  }

  if (flushed > 0 || failed > 0 || metadataDirty) {
    const consideredIds = new Set(pending.map(e => e.id).filter(id => !leftToOthers.has(id) || changes.has(id)))
    const retiredAt = new Date().toISOString()
    const survivorsById = new Map(engrams.filter(e => consideredIds.has(e.id)).map(e => [e.id, e] as const))
    await plur._withStoreLock(plur.paths.engrams, async () => {
      const deliveredOwing = new Set<string>()
      const fresh = await plur._storeAt(plur.paths.engrams).load()
      const merged = fresh
        .filter(e => {
          if (!(consideredIds.has(e.id) && !survivorsById.has(e.id))) return true
          const dest = pushedTo.get(e.id)
          const admitted = admittedWrites.get(e.id)
          const serverId = localToServer.get(e.id)
          const sent = dest && { ...dest, id: serverId, key: admitted?.key, text: sentText.get(e.id), maybeTheirs: maybeTheirs.has(e.id) }
          const outcome = reconcileDeliveredRow(e, { sent, admitted, retiredAt, mode: 'flush' })
          if (outcome.action === 'remove') {
            const owed = (e as any).structured_data._retireRemote as RetireEntry | undefined
            const left = owed && (retireOutcome.has(e.id) ? settleRemoval(owed, retireOutcome.get(e.id)!.done) : owed)
            if (left) deliveredOwing.add(e.id)
            return !!left
          }
          if (outcome.warning) expired_warnings.push(outcome.warning)
          return true
        })
        .map(e => {
          if (deliveredOwing.has(e.id)) return withoutContent(e, '(delivered)')
          const survivor = survivorsById.get(e.id)
          if (!survivor || !stillQueued(e)) return e
          const sSd = (survivor as any).structured_data as Record<string, unknown> | undefined
          if (demotedIds.has(e.id)) {
            if ((e as any).structured_data._outbox.idempotency_key !== demotedKeys.get(e.id)) return e
            const { _outbox: _gone, ...rest } = (e as any).structured_data as Record<string, unknown>
            return { ...e, scope: 'local', visibility: 'private', structured_data: { ...rest, _demoted: sSd?._demoted } } as Engram
          }
          // Failure bookkeeping from a flush attempt never restores an old key onto a row re-queued as a different write.
          const ob = structuredClone((e as any).structured_data._outbox) as OutboxEntry
          for (const c of changes.get(e.id) ?? []) if (ob.idempotency_key === c.key) c.apply(ob)
          return { ...e, structured_data: { ...(e as any).structured_data, _outbox: ob } } as Engram
        })
        .map(e => {
          const lost = unheard.get(e.id)
          const row = { ...e }
          return lost && withdrawUnheard(row, lost, retiredAt) ? row : e
        })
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
      await plur._writeEngrams(plur.paths.engrams, merged, { allowShrink: true })
    }, { retryIfLost: true })
    await plur._syncIndex()
  }

  if (idMapDirty) plur._writeOutboxIdMap({ ...plur._readOutboxIdMap(), ...persistedIdMap })
  return { flushed, failed, deferred, held, skipped, expired_warnings }
}
