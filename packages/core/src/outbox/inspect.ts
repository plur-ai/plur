/**
 * Outbox inspection, pending removal lookup/dismissal, and pre-POST idempotency
 * key persistence (split from outbox-flush.ts).
 */
import { randomUUID } from 'crypto'
import type { Plur } from '../index.js'
import { logger } from '../logger.js'
import type { OwnerConfirmedOption } from '../locked.js'
import { staysHere } from '../may-leave.js'
import { editMoves, interruptedMoves, readMoves } from '../move-record.js'
import { classifyOutboxFailure, credentialChanged, recordedFailureKind } from '../outbox-health.js'
import { noteRows, type RowsSeen } from '../outbox-push.js'
import {
  addressCorrected,
  freezeBody,
  markSend,
  sameServerCorrected,
  sendsSameBody,
  settleRemoval,
  type QueuedWrite,
  type Removal,
} from '../outbox-write.js'
import { FAILURE_POLICY } from '../remote-failure.js'
import { isHostInCooldown, tokenHealthKey } from '../remote-recall.js'
import type { Engram } from '../schemas/engram.js'
import { plurCommand } from '../shell.js'
import { safeOrigin } from '../store/remote-store.js'
import { STORED_PRIVATE_REASON } from '../visibility.js'
import {
  outboxDataOf,
  outboxEntryOf,
  retireEntryOf,
  type OutboxInspectEntry,
  type OutboxListEntry,
  type PendingRemovalInfo,
} from './types.js'

function formatOutboxEntry(
  plur: Plur,
  engrams: Engram[],
  idMap: ReturnType<Plur['_readOutboxIdMap']>,
  now: number,
  id: string,
  kind: 'push' | 'retire',
  ob: OutboxInspectEntry,
): OutboxListEntry {
  const queued_at = typeof ob.queued_at === 'string' ? ob.queued_at : ''
  const queuedMs = queued_at ? Date.parse(queued_at) : NaN
  const target_scope = ob.target_scope ?? '(unknown)'
  const last_status = typeof ob.last_status === 'number' ? ob.last_status : undefined
  const store = plur._writableStoreFor(target_scope)
  const cooldown = store?.url
    ? (() => {
        const c = isHostInCooldown(store.url, now, plur.remoteHealthStatePath(), store.token)
        return c.inCooldown ? c.until : undefined
      })()
    : undefined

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
  const failure = recordedFailureKind(ob)
  if (verdict.state === 'needs_action' && plur._hasWritableStoreFor(target_scope)
    && failure !== undefined && FAILURE_POLICY[failure].reason_code === 'auth_rejected'
    && credentialChanged(ob.last_token_fp, store?.token ? tokenHealthKey(store.token) : undefined)) {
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

export async function listOutboxEntries(plur: Plur): Promise<OutboxListEntry[]> {
  const engrams = await plur._loadCached(plur.paths.engrams)
  const now = Date.now()
  const out: OutboxListEntry[] = []
  const idMap = plur._readOutboxIdMap()

  for (const e of engrams) {
    const sd = outboxDataOf(e)
    const claimUntil = sd ? plur._outboxClaimUntil(e.id, now) : undefined
    const leased = claimUntil ? { leased_until: claimUntil } : {}
    if (sd?._outbox && e.status !== 'retired') {
      const entry = formatOutboxEntry(plur, engrams, idMap, now, e.id, 'push', sd._outbox)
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
      const maybe = sd._retireRemote.maybe_ids
      out.push({
        ...formatOutboxEntry(plur, engrams, idMap, now, e.id, 'retire', sd._retireRemote),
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
      const waits = outboxEntryOf(e)?.waits_for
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
    const rows: Array<{ id: string; statement?: string }> = []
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
  const entry = retireEntryOf(row)
  if (!entry?.maybe_ids?.length) return null
  const s = (plur.config.stores ?? []).find(x => x.url && x.scope === entry.target_scope && sameServerCorrected(entry.target_url, x.url))
  const driver = s && plur._getRemoteDriver({ url: s.url!, token: s.token, scope: s.scope })
  const rows: Array<{ id: string; statement?: string }> = []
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
    const row = corpus.find(e => e.id === id)
    const sends = row || plur._remoteOnly ? [] : readMoves(plur.paths.root)[id] ?? []
    if (sends.length > 0) {
      editMoves(plur.paths.root, m => { delete m[id] })
      return { ids: [] as string[], scope: sends[0].scope }
    }
    const sd = outboxDataOf(row)
    const entry: Removal | undefined = sd?._retireRemote
    if (!row || !sd || !entry?.maybe_ids?.length) throw new Error(`${id} has no removal that waits for a decision.`)
    const { maybe_ids, ...rest } = entry
    const { _retireRemote: _was, ...sdRest } = sd
    const left = settleRemoval(rest, { ids: [], keys: (entry.sends ?? []).map(x => x.key) })
    row.structured_data = { ...sdRest, ...(left ? { _retireRemote: left } : {}) }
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
    const ob = outboxEntryOf(e)
    if (!ob) return undefined
    return ob.body || ob.unsettled?.length || e.relations?.supersedes?.length
      ? undefined
      : plur._writableStoreFor(ob.target_scope)?.url
  }
  const marked = new Set<string>()
  const sendable = (e: Engram): boolean => {
    const ob = outboxEntryOf(e)
    return !!ob && sendsSameBody(ob, e, plur._writableStoreFor(ob.target_scope)?.url)
  }
  const touched = pending.filter(e => !outboxEntryOf(e)?.idempotency_key || bodyUrl(e) !== undefined || sendable(e))
  if (touched.length === 0) return marked
  try {
    await plur._withStoreLock(plur.paths.engrams, async () => {
      marked.clear()
      const fresh = await plur._loadTargeted(touched.map(e => e.id))
      const changed: Engram[] = []
      for (const row of fresh) {
        const ob = outboxEntryOf(row)
        const mine = touched.find(e => e.id === row.id)
        const mineSd = outboxDataOf(mine)
        if (!ob || !mineSd?._outbox || row.status === 'retired') continue
        const had = mineSd._outbox.idempotency_key
        if (had !== undefined && had !== ob.idempotency_key) continue
        ob.idempotency_key ??= randomUUID()
        const url = bodyUrl(row)
        if (url !== undefined) freezeBody(ob, row, url, { ids: [], dropped: [], kept: [] })
        if (sendable(row)) { markSend(ob); marked.add(row.id) }
        changed.push(row)
        mineSd._outbox = structuredClone(ob)
      }
      await plur._updateEngrams(fresh, changed)
      const stamp = plur._engramsFileStamp()
      if (seen && stamp !== undefined) { noteRows(seen, fresh); seen.stamp = stamp }
    }, { retryIfLost: true })
  } catch (err) {
    marked.clear()
    for (const e of touched) {
      const ob = outboxEntryOf(e)
      if (ob) delete ob.idempotency_key
    }
    logger.warning(`[plur:outbox] could not save idempotency keys for ${touched.length} queued write(s): ${(err as Error).message}`)
  }
  return marked
}
