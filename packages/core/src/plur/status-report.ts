import { isFileStoreRow } from '../store/remote-store.js'
import { ExtensionRefusedError } from '../extensions/refused.js'
import { isOwnerLocked } from '../locked.js'
import { computeContentHash } from '../content-hash.js'
import { legacyStorePrefix, parseNamespacedId, storePrefix } from '../engrams.js'
import { queryTimeline } from '../episodes.js'
import { normalizeIsoDate } from '../expiry.js'
import { countInjectionEvents, generateEventId, historyQuotes, readHistoryForEngram, withoutForgottenText } from '../history.js'
import { Plur } from '../index.js'
import { refusalError } from '../write-gate.js'
import { logger } from '../logger.js'
import { type OutboxSummary } from '../outbox-health.js'
import { listPacks } from '../packs.js'
import { gatherReceipt } from '../receipt-io.js'
import type { Receipt } from '../receipt.js'
import type { Engram } from '../schemas/engram.js'
import type { Episode } from '../schemas/episode.js'
import { inspectStoreUpkeep } from '../store-upkeep.js'
import { engramDate } from '../tensions.js'
import type {
    LearnContext,
    LlmFunction
} from '../types.js'
import { type StatusResult } from './types.js'

export interface StatusReportMethods {
  /**
   * Promote an episode to an episodic engram.
   * Creates a new engram with memory_class='episodic' from an episode's summary.
   */
  episodeToEngram(episodeId: string, context?: Omit<LearnContext, 'memory_class'>): Promise<Engram>

  /**
   * Get history events for a specific engram.
   * Returns all events across all months for the given engram ID.
   */
  getEngramHistory(engramId: string): import('../history.js').HistoryEvent[]

  /**
   * An id plus the legacy spelling(s) of the same engram: for a current-form
   * store id, the old three-letter form that older records carry.
   * Records keyed by id (history, tensions) match on this set. Not the
   * reverse — an old-form id was shared by every team store of an org.
   */
  /** @internal */
  _idWithOldForms(engramId: string): Set<string>

  /**
   * Report a failure for a procedural engram.
   * If LLM is provided, generates an improved procedure and updates the engram.
   * Without LLM, logs the failure without rewriting.
   * Returns the updated engram and the failure episode.
   */
  reportFailure(engramId: string, failureContext: string, llm?: LlmFunction): Promise<{ engram: Engram; episode: Episode; evolved: boolean; blocked?: boolean }>

  /** Return system health info. */
  status(options?: { created_after?: string; domain?: string }): Promise<StatusResult>

  /**
   * Counted report of what memory retrieved for this user — the "memory
   * receipt". Local and read-only: reads the primary engram store, installed
   * packs and the co_injection history, and transmits nothing.
   *
   * Scoped to LOCAL memory (primary store + installed packs). Remote/team
   * stores are deliberately excluded so the number is identical whether called
   * from the cold CLI or the warm MCP server; retrievals of team engrams are
   * reported separately as `external_retrieved` rather than counted as deleted.
   */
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

  async reportFailure(engramId: string, failureContext: string, llm?: LlmFunction): Promise<{ engram: Engram; episode: Episode; evolved: boolean; blocked?: boolean }> {
    this._assertWritable()
    // A namespaced id evolves the engram in the one store it names.
    engramId = await this._resolveNamespacedId(engramId, 'evolve')
    const engram = await this.getById(engramId)
    if (!engram) throw new Error(`Engram not found: ${engramId}`)

    // Only procedural engrams can evolve
    const memClass = (engram as any).knowledge_type?.memory_class
    if (memClass !== 'procedural' && engram.type !== 'procedural') {
      throw new Error(`Only procedural engrams can evolve. This engram has type=${engram.type}, memory_class=${memClass}`)
    }

    // Rate limiting: max 3 revisions per procedure per 24h
    const history = readHistoryForEngram(this.paths.root, engramId)
    const dayAgo = new Date(this._now().getTime() - 24 * 60 * 60 * 1000).toISOString()
    const recentEvolutions = history.filter(
      e => e.event === 'procedure_evolved' && e.timestamp > dayAgo
    )
    if (recentEvolutions.length >= 3) {
      throw new Error(`Rate limit: engram ${engramId} has been evolved ${recentEvolutions.length} times in the last 24h (max 3)`)
    }

    // The failure text is kept in the timeline and in the history, so it goes
    // through the write gate first: normalised, and refused when it holds a
    // credential. Nothing has been written yet.
    failureContext = this._admitWrite({
      operation: 'timeline', caller: 'plur.reportFailure', fields: { summary: failureContext },
    }).fields!.summary as string

    // Create failure episode
    const episode = this.capture(`Failure report for ${engramId}: ${failureContext}`, {
      tags: ['failure', 'procedure-evolution'],
    })

    // Log the failure event
    const failureEventId = generateEventId()
    this._appendHistory({
      event: 'failure_reported',
      engram_id: engramId,
      timestamp: this._now().toISOString(),
      data: { failure_context: failureContext, episode_id: episode.id, event_id: failureEventId },
    })

    // Try to evolve the procedure with LLM
    let evolved = false
    // Set when the write gate refuses the rewritten text. The failure report
    // is still linked below; then the refusal is thrown, so the caller learns
    // why the procedure was not rewritten.
    let refusal: Error | null = null
    // A locked procedure is not reworded by a failure report; the report is
    // still linked to it below.
    if (isOwnerLocked(engram)) {
      logger.warning(`[plur] ${engramId} is locked, so the failure report was recorded without rewriting it.`)
      llm = undefined
    }
    if (llm) {
      try {
        const prompt = `You are improving a procedural memory based on a failure report.

Current procedure: "${engram.statement}"
Failure report: "${failureContext}"
${recentEvolutions.length > 0 ? `\nPrevious revisions in last 24h: ${recentEvolutions.length}` : ''}

Generate an improved version of the procedure that prevents this failure. Return ONLY the improved procedure statement, nothing else.`

        const reply = await llm(prompt)
        // The write gate judges the rewritten text like any other change of
        // a memory's text. An extension's write hook attaches after it.
        const admission = reply && reply.trim().length > 0
          ? this.admitWrite({ operation: 'failure_report', caller: 'plur.reportFailure', statement: reply })
          : null
        if (admission && !admission.ok) refusal = refusalError(admission)
        const improved = admission?.ok ? admission.statement! : ''
        if (improved.length > 0) {
          const pass = await this._writePass()
          const eventId = generateEventId()
          const now = this._now().toISOString()

          // Try local primary first.
          const localResult = await this._withStoreLock(this.paths.engrams, async () => {
            const engrams = await this._primaryStore.load()
            const idx = engrams.findIndex(e => e.id === engramId)
            if (idx === -1) return null

            const raw = engrams[idx] as any
            // A save queued from a remote-only folder is not evolved: it is
            // delivered or forgotten as it was saved.
            if (isOwnerLocked(raw)) return { engram: engrams[idx], episode, evolved: false }
            if (Plur._isRemoteOnlyQueued(raw)) {
              logger.warning(`[plur] ${engramId} is a save queued from a remote-only folder; procedure evolution skips it until it is delivered.`)
              return { engram: engrams[idx], episode, evolved: false }
            }
            const oldStatement = raw.statement
            const oldVersion = raw.engram_version ?? 1

            raw.statement = improved
            // The hash MUST follow the statement. `_hashDedup` matches on
            // `content_hash`, so an engram whose hash still describes its
            // PRE-evolution text becomes an attractor: a later write matching
            // that old text hash-matches this engram, which now says something
            // else, and `_recordDuplicate` silently absorbs the write into it.
            raw.content_hash = computeContentHash(raw.statement)
            // Leak guard: the LLM-improved statement can introduce
            // sensitive content. This is a local write, so demotion is coherent:
            // hold it back from the shared scope by demoting to local/private.
            const localOffending = this._admitWrite({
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
            // PLUR rewrites the procedure here, so a hold has nothing to hold
            // back but the version in use: it counts as a no.
            if (pass) await pass.ask('update', raw as Engram, { hold: false })

            await this._writeEngrams(this.paths.engrams, engrams)
            await this._syncIndex()
            pass?.committed('update', raw as Engram)

            this._appendHistory({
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

            evolved = true
            return { engram: engrams[idx], episode, evolved }
          })
          if (localResult) return localResult

          // A procedure of a local file store is nobody's on a server: its text
          // is not offered to one. The failure is still linked below.
          if (isFileStoreRow(engram, this.config.stores ?? [])) return { engram, episode, evolved: false }
          // Remote routing: the engram lives on a remote store. PATCH the new
          // statement; history stays local.
          let blockedRemote = false
          for (const entry of (this.config.stores ?? [])) {
            if (!entry.url || entry.readonly === true) continue
            // remote-only: a personal or non-team url store is out of reach.
            if (this._remoteOnly && !this._remoteOnlyWalkAllows(entry.scope)) continue
            // Leak guard: this is an AUTONOMOUS push to a shared/remote
            // store — there is no coherent demotion (we can't silently re-scope
            // someone else's remote engram). If the improved statement carries
            // content this scope forbids, SKIP the push entirely and warn. Never
            // throw: reportFailure is a background flow and must not crash.
            const remoteOffending = this._admitWrite({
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
            const serverId = this._stripRemotePrefix(engramId, entry.scope)
            const driver = this._getRemoteDriver({ url: entry.url, token: entry.token, scope: entry.scope })
            // The team store's host may also hold personal rows under the same token:
            // act on a bare id only when its row there is in a team scope.
            if (this._remoteOnly && !(await this._remoteRowOwnedByTeam(driver, this._stripRemotePrefix(engramId, entry.scope)))) continue
            if (!(await this._mayChangeRemoteRow(entry, driver, engramId, 'evolve'))) continue
            if (pass) await pass.ask('update', { ...engram, statement: improved }, { hold: false })
            const patched = await driver.patch(serverId, { statement: improved }, engram)
            if (patched) {
              pass?.committed('update', patched)
              this._appendHistory({
                event: 'procedure_evolved',
                engram_id: engramId,
                timestamp: now,
                data: {
                  event_id: eventId,
                  old_statement: engram.statement,
                  new_statement: improved,
                  old_version: (engram as any).engram_version ?? 1,
                  new_version: ((engram as any).engram_version ?? 1) + 1,
                  failure_context: failureContext,
                  failure_episode_id: episode.id,
                  routed_to: 'remote',
                },
              })
              evolved = true
              return { engram: patched, episode, evolved }
            }
          }
          // Leak guard: every candidate remote was skipped because the
          // improved statement was sensitive for its scope. The remote engram is
          // intentionally left unchanged — report a not-evolved/blocked outcome
          // (the failure episode is still linked below) instead of throwing.
          if (blockedRemote) {
            await this._withStoreLock(this.paths.engrams, async () => {
              const engrams = await this._primaryStore.load()
              const idx = engrams.findIndex(e => e.id === engramId)
              if (idx !== -1) {
                const raw = engrams[idx] as any
                if (!raw.episode_ids) raw.episode_ids = []
                raw.episode_ids.push(episode.id)
                await this._writeEngrams(this.paths.engrams, engrams)
                await this._syncIndex()
              }
            })
            return { engram, episode, evolved: false, blocked: true }
          }
          // Neither local nor remote had it — defensive fallback (should not
          // happen since getById succeeded at top of function).
          throw new Error(`Engram not found in any store: ${engramId}`)
        }
      } catch (err) {
        // The `try` above spans the LLM call AND the local/remote writes that
        // follow it, so a genuine store failure lands here too. Log it rather
        // than swallow it: a write that failed must not look like a model that
        // declined.
        //
        // Not rethrown: this path's contract is best-effort evolution, and the
        // fallback below still links the failure episode. An extension's
        // refusal is told to the caller after that, like the write gate's.
        if (err instanceof ExtensionRefusedError) refusal = err
        logger.warning(
          `[plur] reportFailure: could not evolve ${engramId} — ${(err as Error).message}. `
          + `Falling back to linking the failure episode without rewriting.`,
        )
      }
    }

    // Fallback: link failure episode to engram without rewriting
    await this._withStoreLock(this.paths.engrams, async () => {
      const engrams = await this._primaryStore.load()
      const idx = engrams.findIndex(e => e.id === engramId)
      if (idx !== -1) {
        const raw = engrams[idx] as any
        if (!raw.episode_ids) raw.episode_ids = []
        raw.episode_ids.push(episode.id)
        await this._writeEngrams(this.paths.engrams, engrams)
        await this._syncIndex()
      }
    })

    if (refusal) throw refusal

    const updated = await this.getById(engramId)
    return { engram: updated ?? engram, episode, evolved }
  },

  async status(options?: { created_after?: string; domain?: string }): Promise<StatusResult> {
    // Every artifact this diagnostic reads is behind a refuse-on-corrupt loader,
    // and a diagnostic must REPORT a broken artifact rather than die on it.
    // Each is isolated so one bad file cannot suppress the rest of the report —
    // which is the information an operator needs precisely when one file IS bad.
    const storeErrors: Record<string, string> = {}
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
    const lockedCount = active.filter(e => (e as any).commitment === 'locked').length
    // tension_count counts UNRESOLVED persisted tension records — the
    // LLM-validated detector's output — not relations.conflicts, which holds
    // only unvalidated importer heuristics.
    const unresolvedTensions = readOr(
      'tensions',
      () => this.listTensions({ status: ['detected', 'confirmed'] }).length,
      0,
    )

    // Count engrams with version > 1
    const versionedCount = engrams.filter(e => {
      const raw = e as any
      return (raw.engram_version ?? 1) > 1
    }).length

    // Rows served from a remote store's in-process cache are counted apart:
    // they appear only once the cache is warm, so mixing them into a "local"
    // number made it depend on what else this process had done.
    const remoteCached = active.filter(e => (e as any)._fromRemoteStore === true).length

    return {
      engram_count: active.length - remoteCached,
      local_engram_count: active.length - remoteCached,
      remote_cached_engram_count: remoteCached,
      episode_count: episodes.length,
      pack_count: packs.length,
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
      history_events: readOr('history', () => countInjectionEvents(this.paths.root), undefined as any),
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
    const ownIds = primary.map(e => e.id)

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

    const packIds: string[] = []
    for (const pack of this._loadInstalledPacks()) {
      for (const e of pack.engrams) {
        if (e.status === 'active') {
          packIds.push(e.id)
          if (typeof e.statement === 'string' && readable(e)) statements[e.id] = e.statement
        }
      }
    }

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
