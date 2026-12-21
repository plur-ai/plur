/**
 * Single-engram rescope execution, move-record bookkeeping, and batch
 * finalization extracted from `plur/forget-rescope.ts`.
 */
import * as fs from 'fs'
import { randomUUID } from 'crypto'
import { computeContentHash, sameContent } from '../content-hash.js'
import { ExtensionRefusedError } from '../extensions/report.js'
import type { Plur } from '../index.js'
import { loadProjectedPackRows, packProjectionsPath } from '../plur/pack-projection.js'
import {
  cloneInternalMeta,
  internalMetaOf,
  isFromRemoteStore,
  originalIdOf,
  setInternalMeta,
  type InternalStructuredData,
} from '../internal-meta.js'
import { isOwnerLocked, lockedMemoryError } from '../locked.js'
import { logger } from '../logger.js'
import { staysHere, type Stays } from '../may-leave.js'
import { editMoves, endMove, forgetMove, holdsMove, removeSent, type MoveSend } from '../move-record.js'
import { addRemoval, removalOf, sameServer, textHash, withdrawSent, type Removal } from '../outbox-write.js'
import type { RescopeResult } from '../plur/types.js'
import type { WritePass } from '../plur/write-pass.js'
import { classifyRemoteFailure, isAuthFailure, mayHaveStored } from '../remote-failure.js'
import type { Engram } from '../schemas/engram.js'
import { isStorelessScope, STORELESS_SCOPE_FAMILIES } from '../scope-target.js'
import { safeOrigin } from '../store-expand.js'
import type { RemoteStore } from '../store/remote-store.js'
import { lacksContent, movedContent, unsentContent } from '../unsent-content.js'
import { isStoredPrivate, STORED_PRIVATE_REASON } from '../visibility.js'

async function removeSentFromProjectedStore(
  plur: Plur,
  remainingIds: string[],
  replaced: Map<string, MoveSend[]>,
): Promise<void> {
  if (remainingIds.length === 0 || plur._remoteOnly) return
  const projPath = packProjectionsPath(plur)
  if (!fs.existsSync(projPath)) return
  const remainingSet = new Set(remainingIds)
  await plur._withStoreLock(projPath, async () => {
    const fresh = await plur._storeAt(projPath).load()
    let touched = false
    for (const row of fresh) {
      if (!remainingSet.has(row.id)) continue
      removeSent(row, replaced.get(row.id)!, plur._now().toISOString())
      touched = true
    }
    if (touched) await plur._writeEngrams(projPath, fresh, { allowShrink: false })
  })
}

async function applyReplacedRemovals(plur: Plur, replaced: Map<string, MoveSend[]>): Promise<void> {
  if (replaced.size === 0) return
  const updatedPrimary = new Set<string>()
  await plur._withStoreLock(plur.paths.engrams, async () => {
    const fresh = await plur._loadTargeted([...replaced.keys()])
    const changed = fresh.filter(e => replaced.has(e.id))
    for (const row of changed) {
      removeSent(row, replaced.get(row.id)!, plur._now().toISOString())
      updatedPrimary.add(row.id)
    }
    await plur._updateEngrams(fresh, changed)
  })
  const remainingIds = [...replaced.keys()].filter(id => !updatedPrimary.has(id))
  await removeSentFromProjectedStore(plur, remainingIds, replaced)
  for (const [id, old] of replaced) forgetMove(plur.paths.root, id, old.map(m => m.key))
}

/** The local half of one engram's rescope, made later with the others. */
export interface RescopeStep {
  id: string
  /** A request went out for it, so its move record is settled by this step. */
  sent?: true
  /** Only once this other engram of the batch has moved: this one is its duplicate. */
  after?: string
  /** Change the row as it is now, under the store lock. False: leave it. */
  change(row: Engram): boolean | Promise<boolean>
  /** The result, once the write is done (`landed`) or has failed (`error`). */
  done(landed: boolean, error?: Error): RescopeResult
}

/** An engram this batch already moved to the target. */
export interface MovedInBatch { id: string; statement: string; newId: string; row: Engram }

export interface RescopeOneOptions {
  dryRun: boolean
  keepLocal: boolean
  includePrivate: boolean
  ownerConfirmed: boolean
}

/**
 * The in-place half of a local rescope: rewrite `scope` and stamp
 * `structured_data._rescoped`. Returns the new `structured_data` (also set
 * on the row) so the caller can apply its own outbox handling.
 */
export function rewriteScopeInPlace(t: Engram, target: string, now: string): InternalStructuredData {
  const from = t.scope
  t.scope = target
  const nextSd: InternalStructuredData = {
    ...cloneInternalMeta(t),
    _rescoped: { from_scope: from, at: now },
  }
  setInternalMeta(t, nextSd)
  return nextSd
}

/** Is a copy of this memory in `scope` on a server still to be removed? */
export function removalPending(row: Engram, scope: string): boolean {
  let r: Removal | undefined = internalMetaOf(row)?._retireRemote
  while (r && r.target_scope !== scope) r = r.then
  return r !== undefined
}

export const copyPending = (id: string, scope: string): string =>
  `${id} stays here: an earlier copy may already be at "${scope}" and has to be removed first. Run \`plur outbox --flush\`, then move it again.`

// A readonly store entry never receives writes and is always refused.
export function resolveRescopeRoute(
  plur: Plur,
  target: string,
): { route: 'remote'; remoteDriver: RemoteStore } | { route: 'local'; remoteDriver: null } {
  const remoteDriver = plur._resolveRemoteStoreForScope(target)
  const storeEntry = (plur.config.stores ?? []).find(s => s.scope === target)
  // Local-family target check is always case-sensitive as typo protection.
  const isLocalFamily = isStorelessScope(target)
  if (remoteDriver) return { route: 'remote', remoteDriver }
  if (storeEntry?.url && storeEntry.readonly === true) {
    throw new Error(
      `Cannot rescope to "${target}": the configured store for that scope is readonly for this client. `
      + `Ask for write access or pick another scope.`,
    )
  }
  if (isLocalFamily || storeEntry) return { route: 'local', remoteDriver: null }
  const configured = (plur.config.stores ?? []).map(s => s.scope)
  throw new Error(
    `Cannot rescope to "${target}": no configured store matches that scope. `
    + `Valid targets: ${STORELESS_SCOPE_FAMILIES}`
    + (configured.length ? `, or a configured store scope (${configured.join(', ')})` : '')
    + `. Check for typos — an unmatched shared scope would never reach a team store.`,
  )
}

export async function recordRescopeMoves(
  plur: Plur,
  ids: string[],
  target: string,
  url: string,
  opts: { keepLocal: boolean; includePrivate: boolean },
): Promise<Map<string, MoveSend & { again?: boolean; unsettled?: boolean }>> {
  const sends = new Map<string, MoveSend & { again?: boolean; unsettled?: boolean }>()
  const primaryRows = await plur._loadCached(plur.paths.engrams)
  const projectedRows = await loadProjectedPackRows(plur)
  const rows = [...primaryRows, ...projectedRows].filter(e => ids.includes(e.id) && e.status !== 'retired' && e.scope !== target)
  const replaced = new Map<string, MoveSend[]>()
  const record = (edit: Parameters<typeof editMoves>[1]): void => {
    try { editMoves(plur.paths.root, edit) } catch (err) { throw new Error(`Nothing was sent: the move could not be recorded. ${(err as Error).message}`) }
  }
  if (rows.length > 0) record(moves => {
    for (const row of rows) {
      const stays = staysHere(row)
      if (stays && !(opts.includePrivate && stays.why === 'private')) continue
      const content = textHash(movedContent(row))
      const known = moves[row.id] ?? []
      const same = known.find(m => m.scope === target && sameServer(m.url, url) && m.content === content && m.from === row.scope)
      const { keep: _keep, ...before } = same ?? {} as Partial<MoveSend>
      const send: MoveSend = {
        ...(same ? before as MoveSend : { url, scope: target, key: randomUUID(), text: textHash(row.statement), content, from: row.scope }),
        at: plur._now().toISOString(),
        pid: process.pid,
        ...(opts.keepLocal ? { keep: true as const } : {}),
        ...(stays ? { opted: true as const } : {}),
      }
      const old = known.filter(m => m !== same && (!opts.keepLocal || m.scope === target))
      if (old.length > 0) replaced.set(row.id, old)
      moves[row.id] = [...known.filter(m => m !== same), send]
      const unsettled = removalPending(row, target) || old.some(m => m.scope === target)
      sends.set(row.id, { ...send, again: same !== undefined, unsettled })
    }
  })
  await applyReplacedRemovals(plur, replaced)
  return sends
}

async function applyOneProjectionStep(
  fresh: Engram[],
  step: RescopeStep,
  changed: Set<RescopeStep>,
  touched: Set<string>,
): Promise<void> {
  const at = fresh.findIndex(e => e.id === step.id)
  if (at === -1) return
  if (step.after !== undefined && ![...changed].some(s => s.id === step.after)) return
  const row = structuredClone(fresh[at])
  if (!(await step.change(row))) return
  fresh[at] = row
  changed.add(step)
  touched.add(step.id)
}

async function applyStepsToProjectionStore(
  plur: Plur,
  steps: RescopeStep[],
  changed: Set<RescopeStep>,
): Promise<string[]> {
  const remaining = steps.filter(s => !changed.has(s))
  const projPath = packProjectionsPath(plur)
  if (remaining.length === 0 || plur._remoteOnly || !fs.existsSync(projPath)) return []
  let retired: string[] = []
  await plur._withStoreLock(projPath, async () => {
    const fresh = await plur._storeAt(projPath).load()
    const touched = new Set<string>()
    for (const step of remaining) await applyOneProjectionStep(fresh, step, changed, touched)
    if (touched.size === 0) return
    await plur._writeEngrams(projPath, fresh)
    retired = fresh.filter(e => e.status === 'retired' && touched.has(e.id)).map(e => e.id)
    await plur._syncIndex()
  })
  return retired
}

export async function finishRescopeBatch(
  plur: Plur,
  pending: Array<RescopeResult | RescopeStep>,
): Promise<{ results: RescopeResult[]; success: boolean }> {
  const steps = pending.filter((r): r is RescopeStep => 'change' in r)
  const changed = new Set<RescopeStep>()
  let primaryFailed: Error | undefined
  let projFailed: Error | undefined
  let retired: string[] = []
  if (steps.length > 0) {
    try {
      await plur._withStoreLock(plur.paths.engrams, async () => {
        const fresh = await plur._loadTargeted(steps.map(s => s.id))
        for (const step of steps) {
          const at = fresh.findIndex(e => e.id === step.id)
          if (at === -1) continue
          if (step.after !== undefined && ![...changed].some(s => s.id === step.after)) continue
          const row = structuredClone(fresh[at])
          if (!(await step.change(row))) continue
          fresh[at] = row
          changed.add(step)
        }
        if (changed.size === 0) return
        await plur._updateEngrams(fresh, fresh.filter(e => [...changed].some(s => s.id === e.id)))
        retired = fresh.filter(e => e.status === 'retired' && [...changed].some(s => s.id === e.id)).map(e => e.id)
        await plur._syncIndex()
      })
    } catch (err) {
      primaryFailed = err as Error
      changed.clear()
    }
    if (!primaryFailed) {
      const beforeProj = new Set(changed)
      try {
        const projRetired = await applyStepsToProjectionStore(plur, steps, changed)
        if (projRetired.length > 0) retired = [...retired, ...projRetired]
      } catch (err) {
        projFailed = err as Error
        for (const s of [...changed]) {
          if (!beforeProj.has(s)) changed.delete(s)
        }
      }
    }
  }
  const results = pending.map(r => 'change' in r ? r.done(changed.has(r), changed.has(r) ? undefined : (primaryFailed ?? projFailed)) : r)
  if (retired.length > 0) for (const message of plur._dropQuotes(retired)) logger.warning(`[plur] rescope: ${message}`)
  return { results, success: results.every(r => r.status !== 'error') }
}

export function retireRescopedSource(
  plur: Plur,
  id: string,
  toScope: string,
  newId: string,
  result: (error?: Error) => RescopeResult,
  content: string,
): RescopeStep {
  const now = plur._now().toISOString()
  let edited = false
  let pending = false
  return {
    id,
    // A rescope whose source vanished or was already retired during push never records a retirement in history.
    change: t => {
      if (t.status === 'retired') return false
      pending = removalPending(t, toScope)
      if (pending) return false
      edited = textHash(movedContent(t)) !== content
      if (edited) return false
      t.status = 'retired'
      t.updated_at = now
      if (!t.rationale) t.rationale = `Retired: rescoped to ${toScope} as ${newId}`
      const rel = t.relations ?? { broader: [], narrower: [], related: [], conflicts: [], supersedes: [], superseded_by: [] }
      rel.superseded_by = rel.superseded_by ?? []
      if (!rel.superseded_by.includes(newId)) rel.superseded_by.push(newId)
      t.relations = rel
      setInternalMeta(t, {
        ...cloneInternalMeta(t),
        _rescoped: { to_scope: toScope, to_id: newId, at: now },
      })
      return true
    },
    done: (landed, error) => {
      if (landed) {
        plur._appendHistory({
          event: 'engram_retired',
          engram_id: id,
          timestamp: now,
          data: { reason: `rescoped to ${toScope}`, rescoped_to: newId, routed_to: 'rescope' },
        })
      }
      return result(error ?? (pending ? new Error(copyPending(id, toScope)) : edited ? new Error('it was edited while it was being moved') : undefined))
    },
  }
}

function makeLockedRefusal(
  plur: Plur,
  id: string,
  target: string,
  route: 'remote' | 'local',
  opts: RescopeOneOptions,
): (row: Engram) => RescopeResult | null {
  const action = route === 'remote' ? ('remote_push' as const) : ('local_rewrite' as const)
  return (row: Engram): RescopeResult | null => {
    if (opts.ownerConfirmed || !isOwnerLocked(row) || (route === 'remote' && opts.keepLocal)) return null
    const error = lockedMemoryError(id, 'moving it to another scope', ['rescope', id, '--to', { scope: target }],
      plur.paths.root, 'plur rescope <id> --to <scope>').message
    return { id, status: 'error', action, from_scope: row.scope, to_scope: target, refused_locked: true, error }
  }
}

async function validateRescopeSource(
  plur: Plur,
  id: string,
  target: string,
  route: 'remote' | 'local',
  opts: RescopeOneOptions,
  moved: MovedInBatch[],
  lockedRefusal: (row: Engram) => RescopeResult | null,
): Promise<{ source: Engram } | { early: RescopeResult }> {
  const action = route === 'remote' ? ('remote_push' as const) : ('local_rewrite' as const)
  // Rescope only ever moves a memory held in the local primary or projected pack store; secondary/remote rows are never moved.
  const engrams = await plur._loadCached(plur.paths.engrams)
  const source = engrams.find(e => e.id === id) ?? (await loadProjectedPackRows(plur)).find(e => e.id === id)
  if (!source) {
    const elsewhere = await plur.rowForChange(id)
    return {
      early: {
        id, status: 'error', action,
        error: elsewhere
          ? `Engram ${id} lives in a secondary/remote store (scope ${elsewhere.scope}) — rescope supports engrams in the local primary store`
          : `Engram not found: ${id}`,
      },
    }
  }
  if (source.status === 'retired') {
    return { early: { id, status: 'error', action, from_scope: source.scope, error: `Cannot rescope retired engram ${id}` } }
  }
  if (source.scope === target || moved.some(m => m.id === id)) {
    return { early: { id, status: 'noop', action, from_scope: source.scope, to_scope: target, new_id: id } }
  }
  const locked = lockedRefusal(source)
  if (locked) return { early: locked }

  const ctx = plur._engramContextFields(source)
  const scanText = ctx ? `${source.statement}\n${JSON.stringify(ctx)}` : source.statement
  const offending = plur._offendingHitsForScope(scanText, target)
  if (offending.length > 0) {
    const patterns = [...new Set(offending.map(h => h.pattern))].join(', ')
    return {
      early: {
        id, status: 'error', action, from_scope: source.scope, to_scope: target,
        error: `Blocked: sensitive content (${patterns}) must not reach shared scope "${target}". `
          + `Remove the sensitive material (or allow the category via the scope's sensitivity policy) and retry.`,
      },
    }
  }

  const stays = route === 'remote' ? staysHere(source) : null
  if (stays?.why === 'readers') {
    return { early: { id, status: 'error', action, from_scope: source.scope, to_scope: target, error: `Not sent: ${id} stays on this machine because ${stays.reason}.` } }
  }
  if (stays && !opts.includePrivate) {
    return {
      early: {
        id, status: 'error', action, from_scope: source.scope, to_scope: target, refused_private: true,
        error: `Not sent: ${id} stays on this machine because ${STORED_PRIVATE_REASON}. `
          + `To send it to "${target}" anyway, repeat with include_private: true (CLI: --include-private).`,
      },
    }
  }

  const left = route === 'remote' && !opts.keepLocal ? unsentContent(plur._withoutExtensionSlots(source)) : []
  if (left.length > 0) {
    return {
      early: {
        id, status: 'error', action, from_scope: source.scope, to_scope: target,
        error: `Not moved: a team server does not take this part of ${id}: ${left.join(', ')}. It stays here. To send a copy without it and keep this one, repeat with keep_local: true (CLI: --keep-local).`,
      },
    }
  }
  return { source }
}

async function checkTargetDedup(
  plur: Plur,
  id: string,
  source: Engram,
  target: string,
  route: 'remote' | 'local',
  opts: RescopeOneOptions,
  moved: MovedInBatch[],
): Promise<RescopeResult | RescopeStep | null> {
  const action = route === 'remote' ? ('remote_push' as const) : ('local_rewrite' as const)
  const same = sameContent(source.statement)
  const all = await plur._loadAllEngrams()
  const remoteCounts = plur._isRemoteWriteScope(target)
  const lacks = (there: Engram): string[] => lacksContent(there, plur._withoutExtensionSlots(source))
  const existing = all.find(e =>
    e.id !== id && e.status === 'active' && same?.(e) === true && e.scope === target && lacks(e).length === 0
    && (!isFromRemoteStore(e) || remoteCounts))
  const twin = existing ? undefined : moved.find(m => same?.({ statement: m.statement, content_hash: computeContentHash(m.statement) }) === true && lacks(m.row).length === 0)
  if (!existing && !twin) return null

  const targetId = twin?.newId ?? originalIdOf(existing) ?? existing!.id
  if (isFromRemoteStore(existing)) plur._noteSeenOnServer([{ id: targetId, scope: target }])
  const retire = route === 'local' || !opts.keepLocal
  const deduped: RescopeResult = {
    id, status: 'deduped', action, from_scope: source.scope, to_scope: target,
    new_id: targetId,
    ...(route === 'remote' ? { kept_local: opts.keepLocal } : {}),
    ...(opts.dryRun ? { dry_run: true } : {}),
  }
  if (opts.dryRun || !retire) return deduped
  const step = plur._retireRescopedSource(id, target, targetId, error => error
    ? { ...deduped, status: 'error', error: `The same text is already at "${target}" (${targetId}), but the local copy could not be retired: ${error.message}` }
    : deduped, textHash(movedContent(source)))
  if (!twin || route === 'remote') return step
  return {
    ...step, after: twin.id,
    done: (landed, error) => landed || error ? step.done(landed, error)
      : { ...deduped, status: 'error', error: `${twin.id}, which has the same text, was not moved, so ${id} was left as it is.` },
  }
}

function buildRemoteRescopeCopy(id: string, source: Engram, target: string, now: string): Engram {
  const provenance = `rescoped from ${id} (${source.scope})`
  const copy: Engram = {
    ...source,
    scope: target,
    source: source.source ? `${source.source} — ${provenance}` : provenance,
  }
  if (isStoredPrivate(copy)) delete copy.visibility
  const sd = internalMetaOf(source)
  const cleanSd = sd && typeof sd === 'object' && !Array.isArray(sd)
    ? Object.fromEntries(Object.entries(sd).filter(([k]) => !k.startsWith('_')))
    : {}
  setInternalMeta(copy, {
    ...cleanSd,
    _rescoped_from: { id, scope: source.scope, at: now },
  })
  return copy
}

function wrapRemoteSettle(
  plur: Plur,
  id: string,
  source: Engram,
  target: string,
  serverId: string,
  maybeTheirs: boolean,
  send: MoveSend,
  withdrawn: (row: Engram | undefined) => Stays | null,
  notMoved: () => RescopeResult,
  step: RescopeStep,
): RescopeStep {
  const action = 'remote_push' as const
  let refused: RescopeResult | undefined
  return {
    id, sent: true,
    change: async row => {
      if (row.status !== 'retired' && !withdrawn(row)) return await step.change(row)
      if (internalMetaOf(row)?._rescoped?.to_scope === target) return false
      refused = row.status === 'retired'
        ? { id, status: 'error', action, from_scope: source.scope, to_scope: target, new_id: serverId, error: `Not moved: ${id} was forgotten while it was being moved.` }
        : notMoved()
      const sd = cloneInternalMeta(row)
      addRemoval(sd, removalOf({ url: send.url, scope: target, id: serverId, key: send.key, text: send.text, maybeTheirs }), plur._now().toISOString())
      setInternalMeta(row, sd)
      return true
    },
    done: (landed, error) => {
      const result = refused && landed ? refused : step.done(landed, error)
      if (!error && (refused || result.status !== 'error')) forgetMove(plur.paths.root, id, [send.key])
      else endMove(plur.paths.root, id, send.key)
      return result
    },
  }
}

async function rescopeOneRemote(
  plur: Plur,
  id: string,
  source: Engram,
  target: string,
  remoteDriver: RemoteStore,
  opts: RescopeOneOptions,
  moved: MovedInBatch[],
  send: MoveSend | undefined,
  now: string,
  pass: WritePass | null,
  refusal: (movedRow: Engram) => Promise<RescopeResult | null>,
  lockedRefusal: (row: Engram) => RescopeResult | null,
): Promise<RescopeResult | RescopeStep> {
  const action = 'remote_push' as const
  const copy = buildRemoteRescopeCopy(id, source, target, now)
  const withdrawn = (row: Engram | undefined): Stays | null => {
    const cur = staysHere(row)
    return cur && !(cur.why === 'private' && opts.includePrivate) ? cur : null
  }
  const notMoved = (): RescopeResult => ({
    id, status: 'error', action, from_scope: source.scope, to_scope: target, refused_private: true,
    error: `Not moved: ${id} was marked private, or given named readers, while it was being moved, so it stays on this machine.`,
  })
  if (!send) return notMoved()
  const refusedBy = await refusal(copy)
  if (refusedBy) return refusedBy

  const current = (await plur._loadTargeted([id])).find(e => e.id === id)
    ?? (await loadProjectedPackRows(plur)).find(e => e.id === id)
  if (current && withdrawn(current)) return notMoved()
  if (!current || current.status === 'retired' || current.scope !== source.scope || textHash(movedContent(current)) !== send.content || textHash(movedContent(source)) !== send.content) {
    return {
      id, status: 'error', action, from_scope: source.scope, to_scope: target,
      error: `Nothing was sent: ${id} was changed, moved or forgotten while it was being moved. Run the move again if you still want it.`,
    }
  }
  const lockedNow = lockedRefusal(current)
  if (lockedNow) return lockedNow

  let serverId: string
  let maybeTheirs = false
  try {
    const answer = await remoteDriver.appendAndGetServerId(copy, { idempotencyKey: send.key })
    serverId = answer.id
    maybeTheirs = !!answer.deduplicated && !answer.by_key
    if (serverId) plur._noteSeenOnServer([{ id: serverId, scope: target }])
  } catch (err) {
    return handleRemotePushError(plur, id, source, target, send, err)
  }

  if (maybeTheirs && !opts.keepLocal) {
    const there = await remoteDriver.getById(serverId).catch(() => null)
    if (!there) {
      return {
        id, status: 'error', action, from_scope: source.scope, to_scope: target, new_id: serverId, kept_local: true,
        error: `The server says "${target}" already has this text (${serverId}), but that memory could not be read, so ${id} stays here.`,
      }
    }
    const missing = lacksContent(there, plur._withoutExtensionSlots(source))
    if (missing.length > 0) {
      return {
        id, status: 'error', action, from_scope: source.scope, to_scope: target, new_id: serverId, kept_local: true,
        error: `"${target}" already has this text (${serverId}), but not all this memory says (${missing.join(', ')}), so ${id} stays here. Add that there, then forget ${id}.`,
      }
    }
  }

  moved.push({ id, statement: source.statement, newId: serverId, row: source })
  const pushed = (): RescopeResult => {
    plur._appendHistory({
      event: 'engram_rescoped',
      engram_id: id,
      timestamp: now,
      data: { from_scope: source.scope, to_scope: target, new_id: serverId, routed_to: 'remote', kept_local: opts.keepLocal },
    })
    pass?.committed('update', { ...copy, id: serverId })
    return { id, status: 'rescoped', action, from_scope: source.scope, to_scope: target, new_id: serverId, kept_local: opts.keepLocal }
  }
  const baseStep: RescopeStep = !opts.keepLocal
    ? plur._retireRescopedSource(id, target, serverId, error => error
      ? {
          id, status: 'error', action, from_scope: source.scope, to_scope: target, new_id: serverId, kept_local: opts.keepLocal,
          error: `Pushed to "${target}" as ${serverId}, but the local source could not be retired: ${error.message}. Both copies are now active; run the same move again to settle it.`,
        }
      : pushed(), send.content)
    : {
        id,
        change: row => {
          if (!isStoredPrivate(row)) return false
          delete row.visibility
          return true
        },
        done: (_landed, error) => {
          if (error) logger.warning(`[plur] ${id} was sent to "${target}" but its local copy could not be updated: ${error.message}`)
          return pushed()
        },
      }
  return wrapRemoteSettle(plur, id, source, target, serverId, maybeTheirs, send, withdrawn, notMoved, baseStep)
}

function handleRemotePushError(
  plur: Plur,
  id: string,
  source: Engram,
  target: string,
  send: MoveSend,
  err: unknown,
): RescopeResult | RescopeStep {
  const action = 'remote_push' as const
  // When a remote rescope push fails, the source stays unchanged and an outbox retry is never queued.
  const msg = (err as Error).message
  const failure = classifyRemoteFailure(err)
  endMove(plur.paths.root, id, send.key)
  if (mayHaveStored(failure)) {
    const unknown: RescopeResult = {
      id, status: 'error', action, from_scope: source.scope, to_scope: target, outcome_unknown: true,
      error: `The server did not answer, so it is not known whether ${id} reached "${target}". It is still here. `
        + 'Run the same move again to settle it; forgetting it or marking it private removes the copy if there is one.',
    }
    return {
      id, sent: true,
      change: row => {
        if (holdsMove(plur.paths.root, id, send.key)) return false
        removeSent(row, [send], plur._now().toISOString())
        return true
      },
      done: () => unknown,
    }
  }
  const authHint = isAuthFailure(failure) ? ' The store token was refused (401/403) — re-authenticate and retry.' : ''
  return {
    id, status: 'error', action, from_scope: source.scope, to_scope: target,
    error: `Remote push failed — source engram left untouched: ${msg}.${authHint}`,
  }
}

function rescopeOneLocal(
  plur: Plur,
  id: string,
  source: Engram,
  target: string,
  moved: MovedInBatch[],
  now: string,
  pass: WritePass | null,
  refusal: (movedRow: Engram) => Promise<RescopeResult | null>,
  lockedRefusal: (row: Engram) => RescopeResult | null,
): RescopeStep {
  const action = 'local_rewrite' as const
  moved.push({ id, statement: source.statement, newId: id, row: source })
  let cancelledOutbox: { target_url: string; target_scope: string } | undefined
  let refusedMove: RescopeResult | null = null
  let movedRow: Engram | undefined
  let lockedMeanwhile: RescopeResult | null = null
  return {
    id,
    change: async t => {
      if (t.status === 'retired') return false
      lockedMeanwhile = lockedRefusal(t)
      if (lockedMeanwhile) return false
      const from = t.scope
      const nextSd = rewriteScopeInPlace(t, target, now)
      const ob = nextSd._outbox
      if (ob?.target_url) {
        cancelledOutbox = { target_url: ob.target_url, target_scope: ob.target_scope ?? from }
        withdrawSent(nextSd, ob, plur._now().toISOString())
        delete nextSd._outbox
      }
      setInternalMeta(t, nextSd)
      refusedMove = await refusal(t)
      if (refusedMove) return false
      movedRow = t
      return true
    },
    done: (landed, error) => {
      if (refusedMove) return refusedMove
      if (lockedMeanwhile) return lockedMeanwhile
      if (!landed) {
        return {
          id, status: 'error', action, from_scope: source.scope, to_scope: target,
          error: error
            ? `The store could not be written, so ${id} was not moved: ${error.message}`
            : `Engram ${id} changed underneath the rescope (retired or removed concurrently) — nothing written`,
        }
      }
      plur._appendHistory({
        event: 'engram_rescoped',
        engram_id: id,
        timestamp: now,
        data: {
          from_scope: source.scope, to_scope: target, new_id: id, routed_to: 'local',
          ...(cancelledOutbox ? { cancelled_outbox: cancelledOutbox } : {}),
        },
      })
      if (movedRow) pass?.committed('update', movedRow)
      if (cancelledOutbox) {
        logger.warning(
          `[plur] rescope of ${id} cancelled a pending delivery to ${safeOrigin(cancelledOutbox.target_url)} `
          + `(scope "${cancelledOutbox.target_scope}"). That queued write would have re-delivered the engram to the `
          + `store it was moved away from once the host recovered.`,
        )
      }
      return {
        id, status: 'rescoped', action, from_scope: source.scope, to_scope: target, new_id: id,
        ...(cancelledOutbox ? { cancelled_outbox: cancelledOutbox } : {}),
      }
    },
  }
}

/** Execute one engram's rescope (validation, target dedup, dry-run, or remote/local move step). */
export async function rescopeOne(
  plur: Plur,
  id: string,
  target: string,
  route: 'remote' | 'local',
  remoteDriver: RemoteStore | null,
  opts: RescopeOneOptions,
  moved: MovedInBatch[],
  send?: MoveSend,
): Promise<RescopeResult | RescopeStep> {
  const action = route === 'remote' ? ('remote_push' as const) : ('local_rewrite' as const)
  const lockedRefusal = makeLockedRefusal(plur, id, target, route, opts)
  const checked = await validateRescopeSource(plur, id, target, route, opts, moved, lockedRefusal)
  if ('early' in checked) return checked.early
  const { source } = checked

  const deduped = await checkTargetDedup(plur, id, source, target, route, opts, moved)
  if (deduped) return deduped

  if (opts.dryRun) {
    const pendingOutbox = route === 'local' ? internalMetaOf(source)?._outbox : undefined
    return {
      id, status: 'rescoped', action, from_scope: source.scope, to_scope: target,
      ...(route === 'remote' ? { kept_local: opts.keepLocal } : { new_id: id }),
      ...(pendingOutbox?.target_url
        ? { cancelled_outbox: { target_url: pendingOutbox.target_url, target_scope: pendingOutbox.target_scope ?? source.scope } }
        : {}),
      dry_run: true,
    }
  }

  const now = plur._now().toISOString()
  const pass = await plur._writePass()
  const refusal = async (movedRow: Engram): Promise<RescopeResult | null> => {
    try { await pass?.ask('update', movedRow, { hold: false }) } catch (err) {
      if (!(err instanceof ExtensionRefusedError)) throw err
      return { id, status: 'error', action, from_scope: source.scope, to_scope: target, error: err.message }
    }
    return null
  }

  if (route === 'remote') {
    return rescopeOneRemote(plur, id, source, target, remoteDriver!, opts, moved, send, now, pass, refusal, lockedRefusal)
  }
  return rescopeOneLocal(plur, id, source, target, moved, now, pass, refusal, lockedRefusal)
}
