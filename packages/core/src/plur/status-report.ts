import { readAssociationHistory, type AssociationSeries } from '../association-history.js'
import { isFileStoreRow } from '../store/remote-store.js'
import { ExtensionRefusedError } from '../extensions/report.js'
import { isOwnerLocked } from '../locked.js'
import { computeContentHash } from '../content-hash.js'
import { legacyStorePrefix, parseNamespacedId, storePrefix } from '../engrams.js'
import { queryTimeline } from '../episodes.js'
import { normalizeIsoDate } from '../expiry.js'
import { countInjectionEvents, generateEventId, historyQuotes, readHistoryForEngram, withoutForgottenText } from '../history.js'
import type { Plur } from '../index.js'
import { isRemoteOnlyQueued } from '../remote-only-rows.js'
import { isFromRemoteStore, storeScopeOf } from '../internal-meta.js'
import { refusalError } from '../write-gate.js'
import { logger } from '../logger.js'
import { type OutboxSummary } from '../outbox-health.js'
import { basename } from 'path'
import { listPacks } from '../packs.js'
import { isPackProjected, projectedPackMembership } from '../packs/projection.js'
import { isPackRowVisibleInRemoteOnly, loadProjectedPackRows, visibleInstalledPacks } from './pack-projection.js'
import { gatherReceipt } from '../receipt-io.js'
import type { Receipt } from '../receipt.js'
import type { Engram } from '../schemas/engram.js'
import type { Episode } from '../schemas/episode.js'
import { inspectStoreUpkeep } from '../store-upkeep.js'
import { engramDate } from '../tensions.js'
import type {
  LearnContext,
  LlmFunction,
} from '../types.js'
import { type ReportFailureResult, type StatusResult } from './types.js'
import { suppressionProblem } from '../suppression-store.js'

export interface StatusReportMethods {
  /** Promote an episode summary to a new episodic engram (`memory_class: 'episodic'`). */
  episodeToEngram(episodeId: string, context?: Omit<LearnContext, 'memory_class'>): Promise<Engram>

  /** Return all history events across months for `engramId`. */
  getEngramHistory(engramId: string): import('../history.js').HistoryEvent[]

  /** How this store's co-access links developed, as far as it was recorded: one series per direction. */
  associationHistory(): AssociationSeries[]

  /** @internal */
  _idWithOldForms(engramId: string): Set<string>

  /** Record a procedural failure episode and optionally evolve the procedure with `llm`. */
  reportFailure(engramId: string, failureContext: string, llm?: LlmFunction): Promise<ReportFailureResult>

  /** Return system health info. */
  status(options?: { created_after?: string; domain?: string }): Promise<StatusResult>

  /** Local read-only memory retrieval receipt over primary store, installed packs, and `co_injection` history. */
  receipt(options?: { days?: number; now?: Date; session_id?: string }): Promise<Receipt>
}

export const statusReportMethods: StatusReportMethods & ThisType<Plur> = {
  async episodeToEngram(episodeId: string, context?: Omit<LearnContext, 'memory_class'>): Promise<Engram> {
    this._remoteOnlyRefuseLocalStore('Turning a timeline episode into a memory')
    const episodes = queryTimeline(this.paths.episodes)
    const episode = episodes.find(e => e.id === episodeId)
    if (!episode) throw new Error(`Episode not found: ${episodeId}`)

    const engram = await this.learn(episode.summary, {
      ...context,
      type: context?.type ?? 'behavioral',
      source: context?.source ?? `episode:${episodeId}`,
      memory_class: 'episodic',
      session_episode_id: episodeId,
    })

    this._appendHistory({
      event: 'engram_promoted',
      engram_id: engram.id,
      timestamp: this._now().toISOString(),
      data: { from_episode: episodeId },
    })

    return engram
  },

  associationHistory(): AssociationSeries[] {
    // remote-only: history is personal-store bookkeeping.
    return this._remoteOnly ? [] : readAssociationHistory(this.paths.root)
  },

  getEngramHistory(engramId: string): import('../history.js').HistoryEvent[] {
    // remote-only: history is personal-store bookkeeping.
    if (this._remoteOnly) return []
    // A team engram's older events are keyed by its legacy three-letter id
    // form; a lookup by its current id returns them too. Not the reverse: an
    // old-form id was shared by every team store of an org, so it cannot say
    // which store's new-form events are its own.
    const ids = this._idWithOldForms(engramId)
    const events = readHistoryForEngram(this.paths.root, ids)
    // The text of a forgotten memory is not returned. Judged from the log
    // itself, which this call can read without loading a store.
    const retired = (evs: readonly { event: string; engram_id: string }[]): string[] =>
      evs.filter(e => e.event === 'engram_retired').map(e => e.engram_id)
    const forgotten = new Set(retired(events).length > 0 ? ids : [])
    const quoted = new Set(events.flatMap(historyQuotes))
    if (quoted.size > 0) for (const id of retired(readHistoryForEngram(this.paths.root, quoted))) forgotten.add(id)
    return withoutForgottenText(events, forgotten)
  },

  _idWithOldForms(engramId: string): Set<string> {
    const ids = new Set([engramId])
    const ns = parseNamespacedId(engramId, true)
    if (!ns) return ids
    for (const store of this.config.stores ?? []) {
      if (typeof store.scope !== 'string' || storePrefix(store.scope) !== ns.prefix) continue
      ids.add(ns.bare.replace(/^(ENG|ABS|META)-/, `$1-${legacyStorePrefix(store.scope)}-`))
    }
    return ids
  },

  // A store failure during reportFailure is always logged, never swallowed as if the model declined.
  async reportFailure(engramId: string, failureContext: string, llm?: LlmFunction): Promise<ReportFailureResult> {
    this._assertWritable()
    const { resolvedId, engram, recentCount } = await validateFailureTarget(this, engramId)
    engramId = resolvedId

    // The failure text is kept in the timeline and in the history, so it goes
    // through the write gate first: normalised, and refused when it holds a
    // credential. Nothing has been written yet.
    failureContext = this._admitWrite({
      operation: 'timeline', caller: 'plur.reportFailure', fields: { summary: failureContext },
    }).fields!.summary as string

    const episode = this.capture(`Failure report for ${engramId}: ${failureContext}`, {
      tags: ['failure', 'procedure-evolution'],
    })
    const linkEpisode = () => linkFailureEpisode(this, engramId, episode.id)

    this._appendHistory({
      event: 'failure_reported',
      engram_id: engramId,
      timestamp: this._now().toISOString(),
      data: { failure_context: failureContext, episode_id: episode.id, event_id: generateEventId() },
    })

    // When the write gate refuses the rewritten text, the failure report is still linked and the refusal is always thrown.
    let refusal: Error | null = null
    if (isOwnerLocked(engram)) {
      logger.warning(`[plur] ${engramId} is locked, so the failure report was recorded without rewriting it.`)
      llm = undefined
    }

    if (llm) {
      const outcome = await attemptProcedureEvolution(this, {
        engramId, engram, failureContext, recentCount, episode, llm, linkEpisode,
      })
      if (outcome.result) return outcome.result
      if (outcome.refusal) refusal = outcome.refusal
    }

    await linkEpisode()
    if (refusal) throw refusal

    const updated = await this.getById(engramId)
    return { engram: updated ?? engram, episode, evolved: false }
  },

  async status(options?: { created_after?: string; domain?: string }): Promise<StatusResult> {
    // Every artifact this diagnostic reads is behind a refuse-on-corrupt loader,
    // and a diagnostic must REPORT a broken artifact rather than die on it.
    // Each is isolated so one bad file cannot suppress the rest of the report —
    // which is the information an operator needs precisely when one file IS bad.
    const storeErrors: Record<string, string> = {}
    const suppressions = suppressionProblem(this.paths.root)
    if (suppressions) storeErrors.suppressions = suppressions
    const readOr = <T>(name: string, read: () => T, fallback: T): T => {
      try {
        return read()
      } catch (err) {
        storeErrors[name] = (err as Error).message
        return fallback
      }
    }
    const readOrAsync = async <T>(name: string, read: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await read()
      } catch (err) {
        storeErrors[name] = (err as Error).message
        return fallback
      }
    }
    // The corpus itself included: if engrams.yaml is the broken file, a thrown
    // status is the least useful possible response to "what is wrong?".
    const engrams = await readOrAsync('engrams', () => this._loadAllEngrams(), [] as Engram[])
    const episodes = readOr('episodes', () => queryTimeline(this.paths.episodes), [] as ReturnType<typeof queryTimeline>)
    const packs = readOr('packs', () => listPacks(this.paths.packs), [] as ReturnType<typeof listPacks>)

    let active = engrams.filter(e => e.status !== 'retired')
    if (options?.domain) {
      active = active.filter(e => e.domain?.startsWith(options.domain!))
    }
    if (options?.created_after) {
      // Validated, not trusted. The comparison below is LEXICOGRAPHIC against
      // a `YYYY-MM-DD` stamp, which is right for a well-formed date and
      // silently wrong for anything else ("last week" or "2026-13-99" sort
      // after every real date and return 0).
      //
      // Reuses `normalizeIsoDate` rather than adding a second date rule: it
      // rejects both malformed shapes and impossible calendar dates
      // (2026-02-30), and one definition means the two cannot disagree.
      const cutoff = normalizeIsoDate(options.created_after)
      if (!cutoff) {
        throw new TypeError(
          `plur.status: created_after must be an ISO date (YYYY-MM-DD), got "${options.created_after}". `
          + `Dates are compared as strings, so a malformed value would return a silently wrong count.`,
        )
      }
      active = active.filter(e => { const d = engramDate(e); return d !== undefined && d >= cutoff })
    }
    const lockedCount = active.filter(e => e.commitment === 'locked').length
    const unresolvedTensions = readOr(
      'tensions',
      () => this.listTensions({ status: ['detected', 'confirmed'] }).length,
      0,
    )

    // Count engrams with version > 1
    const versionedCount = engrams.filter(e => (e.engram_version ?? 1) > 1).length

    // Rows served from a remote store's in-process cache are counted apart:
    // they appear only once the cache is warm, so mixing them into a "local"
    // number made it depend on what else this process had done.
    const remoteCached = active.filter(e => isFromRemoteStore(e)).length

    return {
      engram_count: active.length - remoteCached,
      local_engram_count: active.length - remoteCached,
      remote_cached_engram_count: remoteCached,
      episode_count: episodes.length,
      pack_count: packs.filter(p => p.registered).length,
      ...(packs.some(p => !p.registered) ? { unregistered_pack_dirs: packs.filter(p => !p.registered).map(p => basename(p.path)) } : {}),
      storage_root: this.paths.root,
      provenance_identity: this._configuredIdentity() ?? 'agent:unidentified',
      config: this.config,
      locked_count: lockedCount,
      tension_count: unresolvedTensions,
      versioned_engram_count: versionedCount,
      outbox_count: await readOrAsync('outbox', () => this.outboxCount(), 0),
      ...(await (async () => {
        const summary = await readOrAsync('outbox', () => this.outboxSummary(), undefined as OutboxSummary | undefined)
        if (!summary) return {}
        return {
          outbox_needs_action: summary.needs_action,
          ...(summary.needs_action > 0 ? { outbox_attention: summary.scopes } : {}),
          ...(summary.held?.length ? { outbox_held: summary.held } : {}),
          ...(this.outboxFileProblem() ? { outbox_file_problem: this.outboxFileProblem() } : {}),
        }
      })()),
      ...(() => {
        const held = this.heldServerClaims()
        return held.length ? { held_server_claims: held } : {}
      })(),
      history_events: readOr<StatusResult['history_events']>('history', () => countInjectionEvents(this.paths.root), undefined),
      ...(this._primaryStore.kind === 'yaml' && !this._remoteOnly
        ? { upkeep: readOr('upkeep', () => inspectStoreUpkeep(this._primaryStore.location ?? this.paths.engrams, this.paths.config), undefined) } : {}),
      ...(this._lastIndexError ? { index_error: this._lastIndexError } : {}),
      ...(Object.keys(storeErrors).length > 0 ? { store_errors: storeErrors } : {}),
      // Back-compat alias: the older name of `store_errors.packs`.
      ...(storeErrors.packs ? { pack_registry_error: storeErrors.packs } : {}),
      ...(this._spreadDrops.dropped_unresolvable > 0 || this._spreadDrops.dropped_retired > 0
        ? { spread_drops: { ...this._spreadDrops } }
        : {}),
    }
  },

  async receipt(options?: { days?: number; now?: Date; session_id?: string }): Promise<Receipt> {
    const primary = (await this._loadCached(this.paths.engrams)).filter(e => e.status === 'active')
    const ownIds = primary.filter(e => !e.pack).map(e => e.id)

    // Statement snippets for the "most relied on" list, so it reads as memories
    // rather than opaque ids. Built only from LOCAL engrams (primary store +
    // installed packs); remote/team-store statements are never included. The
    // snippet is sanitized downstream and does surface in the MCP result, but
    // only for the caller's own engrams — content that agent already receives
    // via injection, so no new disclosure.
    const statements: Record<string, string> = {}
    const readable = this._readable()
    for (const e of primary) {
      if (typeof e.statement === 'string' && readable(e)) statements[e.id] = e.statement
    }

    const packIdSet = new Set<string>(primary.filter(e => Boolean(e.pack)).map(e => e.id))
    const allProjected = this._remoteOnly?.blocked
      ? []
      : await loadProjectedPackRows(this, { allowRemoteOnly: true })
    const excludeProjected = projectedPackMembership(allProjected)
    const ro = this._remoteOnly?.scope
    const deliverableScope = this._remoteOnly
      ? (ro && this._isDeliverableTeamScope(ro) ? ro : null)
      : null
    for (const e of allProjected) {
      if (e.status !== 'active') continue
      if (this._remoteOnly && !isPackRowVisibleInRemoteOnly(e, deliverableScope)) continue
      packIdSet.add(e.id)
      if (typeof e.statement === 'string' && readable(e)) statements[e.id] = e.statement
    }
    for (const pack of visibleInstalledPacks(this)) {
      if (isPackProjected(excludeProjected, pack.manifest.name, pack.dir)) continue
      for (const e of pack.engrams) {
        if (e.status !== 'active' || excludeProjected.ids.has(e.id)) continue
        packIdSet.add(e.id)
        if (typeof e.statement === 'string' && readable(e)) statements[e.id] = e.statement
      }
    }
    const packIds = [...packIdSet]

    // A retrieved id namespaced with a configured store's prefix (ENG-DFU-…) is
    // a team-store engram this local receipt doesn't scope — mark those prefixes
    // so they read as external, not as retired.
    const externalPrefixes: string[] = []
    for (const store of this.config.stores ?? []) {
      // Both prefix forms: older receipts carry the legacy one.
      for (const p of [storePrefix(store.scope), legacyStorePrefix(store.scope)]) {
        externalPrefixes.push(`ENG-${p}-`, `ABS-${p}-`, `META-${p}-`)
      }
    }

    return gatherReceipt(this.paths.root, ownIds, packIds, externalPrefixes, { ...options, statements })
  },
}

// ---------------------------------------------------------------------------
// reportFailure decomposition helpers
// ---------------------------------------------------------------------------

async function validateFailureTarget(
  plur: Plur,
  engramId: string,
): Promise<{ resolvedId: string; engram: Engram; recentCount: number }> {
  const resolvedId = await plur._resolveNamespacedId(engramId, 'evolve')
  const engram = await plur.getById(resolvedId)
  if (!engram || engram.status === 'retired') throw new Error(`Engram not found: ${resolvedId}`)

  const memClass = engram.knowledge_type?.memory_class
  if (memClass !== 'procedural' && engram.type !== 'procedural') {
    throw new Error(`Only procedural engrams can evolve. This engram has type=${engram.type}, memory_class=${memClass}`)
  }

  const history = readHistoryForEngram(plur.paths.root, resolvedId)
  const dayAgo = new Date(plur._now().getTime() - 24 * 60 * 60 * 1000).toISOString()
  const recentCount = history.filter(e => e.event === 'procedure_evolved' && e.timestamp > dayAgo).length
  if (recentCount >= 3) {
    throw new Error(`Rate limit: engram ${resolvedId} has been evolved ${recentCount} times in the last 24h (max 3)`)
  }
  return { resolvedId, engram, recentCount }
}

async function linkFailureEpisode(plur: Plur, engramId: string, episodeId: string): Promise<void> {
  await plur._withStoreLock(plur.paths.engrams, async () => {
    const engrams = await plur._primaryStore.load()
    const raw = engrams.find(e => e.id === engramId)
    if (!raw) return
    if (!raw.episode_ids) raw.episode_ids = []
    raw.episode_ids.push(episodeId)
    await plur._writeEngrams(plur.paths.engrams, engrams)
    await plur._syncIndex()
  })
}

async function evolveLocalProcedure(
  plur: Plur,
  params: {
    engramId: string
    improved: string
    episode: Episode
    failureContext: string
    eventId: string
    now: string
    pass: Awaited<ReturnType<Plur['_writePass']>>
  },
): Promise<ReportFailureResult | null> {
  const { engramId, improved, episode, failureContext, eventId, now, pass } = params
  return plur._withStoreLock(plur.paths.engrams, async () => {
    const engrams = await plur._primaryStore.load()
    const idx = engrams.findIndex(e => e.id === engramId)
    if (idx === -1) return null

    const raw = engrams[idx]
    if (isOwnerLocked(raw)) return { engram: raw, episode, evolved: false }
    if (isRemoteOnlyQueued(raw)) {
      logger.warning(`[plur] ${engramId} is a save queued from a remote-only folder; procedure evolution skips it until it is delivered.`)
      return { engram: raw, episode, evolved: false }
    }
    const oldStatement = raw.statement
    const oldVersion = raw.engram_version ?? 1

    raw.statement = improved
    raw.content_hash = computeContentHash(raw.statement)
    const localOffending = plur._admitWrite({
      operation: 'failure_report', caller: 'plur.reportFailure', statement: improved, scope: raw.scope ?? 'global',
    }).offending
    if (localOffending.length > 0) {
      const patterns = [...new Set(localOffending.map(h => h.pattern))].join(', ')
      logger.warning(
        `[plur] sensitive content (${patterns}) held back from shared scope "${raw.scope}" — ` +
        `demoted to local/private so it is not written to a shared store. ` +
        `Re-scope deliberately if this is a false positive.`,
      )
      raw.scope = 'local'
      raw.visibility = 'private'
    }
    raw.engram_version = oldVersion + 1
    raw.previous_version_ref = { event_id: eventId, changed_at: now }
    if (!raw.episode_ids) raw.episode_ids = []
    raw.episode_ids.push(episode.id)
    if (pass) await pass.ask('update', raw, { hold: false })

    await plur._writeEngrams(plur.paths.engrams, engrams)
    await plur._syncIndex()
    pass?.committed('update', raw)

    plur._appendHistory({
      event: 'procedure_evolved',
      engram_id: engramId,
      timestamp: now,
      data: {
        event_id: eventId,
        old_statement: oldStatement,
        new_statement: improved,
        old_version: oldVersion,
        new_version: oldVersion + 1,
        failure_context: failureContext,
        failure_episode_id: episode.id,
      },
    })
    return { engram: raw, episode, evolved: true }
  })
}

async function evolveRemoteProcedure(
  plur: Plur,
  params: {
    engram: Engram
    engramId: string
    improved: string
    episode: Episode
    failureContext: string
    eventId: string
    now: string
    pass: Awaited<ReturnType<Plur['_writePass']>>
  },
): Promise<{ result: ReportFailureResult } | { blockedRemote: true } | null> {
  const { engram, engramId, improved, episode, failureContext, eventId, now, pass } = params
  let blockedRemote = false
  for (const entry of (plur.config.stores ?? [])) {
    if (!entry.url || entry.readonly === true) continue
    if (storeScopeOf(engram) !== entry.scope) continue
    if (plur._remoteOnly && !plur._remoteOnlyWalkAllows(entry.scope)) continue
    // Leak guard: sensitive content is never pushed to a remote shared scope — skip and warn without throwing.
    const remoteOffending = plur._admitWrite({
      operation: 'failure_report', caller: 'plur.reportFailure', statement: improved, scope: entry.scope,
    }).offending
    if (remoteOffending.length > 0) {
      const patterns = [...new Set(remoteOffending.map(h => h.pattern))].join(', ')
      logger.warning(
        `[plur] sensitive content (${patterns}) blocked from remote shared scope "${entry.scope}" — ` +
        `procedure evolution NOT pushed. The remote engram is unchanged.`,
      )
      blockedRemote = true
      continue
    }
    const serverId = plur._stripRemotePrefix(engramId, entry.scope)
    const driver = plur._getRemoteDriver({ url: entry.url, token: entry.token, scope: entry.scope })
    if (plur._remoteOnly && !(await plur._remoteRowOwnedByTeam(driver, serverId))) continue
    const held = await driver.getById(serverId)
    if (!held || !plur._rowInStore(held, entry)) continue
    if (!(await plur._mayChangeRemoteRow(entry, driver, engramId, 'evolve', held))) continue
    if (pass) await pass.ask('update', { ...engram, statement: improved }, { hold: false })
    const patched = await driver.patch(serverId, { statement: improved }, engram)
    if (patched) {
      pass?.committed('update', patched)
      plur._appendHistory({
        event: 'procedure_evolved',
        engram_id: engramId,
        timestamp: now,
        data: {
          event_id: eventId,
          old_statement: engram.statement,
          new_statement: improved,
          old_version: engram.engram_version ?? 1,
          new_version: (engram.engram_version ?? 1) + 1,
          failure_context: failureContext,
          failure_episode_id: episode.id,
          routed_to: 'remote',
        },
      })
      return { result: { engram: patched, episode, evolved: true } }
    }
  }
  return blockedRemote ? { blockedRemote: true } : null
}

async function attemptProcedureEvolution(
  plur: Plur,
  params: {
    engramId: string
    engram: Engram
    failureContext: string
    recentCount: number
    episode: Episode
    llm: LlmFunction
    linkEpisode: () => Promise<void>
  },
): Promise<{ result?: ReportFailureResult; refusal?: Error }> {
  const { engramId, engram, failureContext, recentCount, episode, llm, linkEpisode } = params
  let refusal: Error | undefined
  try {
    const prompt = `You are improving a procedural memory based on a failure report.

Current procedure: "${engram.statement}"
Failure report: "${failureContext}"
${recentCount > 0 ? `\nPrevious revisions in last 24h: ${recentCount}` : ''}

Generate an improved version of the procedure that prevents this failure. Return ONLY the improved procedure statement, nothing else.`

    const reply = await llm(prompt)
    const admission = reply && reply.trim().length > 0
      ? plur.admitWrite({ operation: 'failure_report', caller: 'plur.reportFailure', statement: reply })
      : null
    if (admission && !admission.ok) refusal = refusalError(admission)
    const improved = admission?.ok ? admission.statement! : ''
    if (improved.length === 0) return { refusal }

    const pass = await plur._writePass()
    const eventId = generateEventId()
    const now = plur._now().toISOString()

    const localResult = await evolveLocalProcedure(plur, { engramId, improved, episode, failureContext, eventId, now, pass })
    if (localResult) return { result: localResult }

    if (isFileStoreRow(engram, plur.config.stores ?? [])) return { result: { engram, episode, evolved: false } }

    const remoteOutcome = await evolveRemoteProcedure(plur, { engram, engramId, improved, episode, failureContext, eventId, now, pass })
    if (remoteOutcome && 'result' in remoteOutcome) return { result: remoteOutcome.result }
    if (remoteOutcome && 'blockedRemote' in remoteOutcome) {
      await linkEpisode()
      return { result: { engram, episode, evolved: false, blocked: true } }
    }
    throw new Error(`Engram not found in any store: ${engramId}`)
  } catch (err) {
    if (err instanceof ExtensionRefusedError) refusal = err
    logger.warning(
      `[plur] reportFailure: could not evolve ${engramId} — ${(err as Error).message}. `
      + `Falling back to linking the failure episode without rewriting.`,
    )
    return { refusal }
  }
}
