import { newFileMode } from '../store-access.js'
import { forgetMove, readMoves, withdrawMoves } from '../move-record.js'
import { dropOldQuotesOnce } from '../forgotten-quotes.js'
import { knownExtensionNames, withoutExtensionSlots } from '../extensions/slots.js'
import { YamlPrimaryStore } from '../store/yaml-primary-store.js'
import * as fs from 'fs'
import { join, resolve } from 'path'
import { resolveBackendTier, type BackendSelection } from '../backend-selection.js'
import { maybeDailyBackup } from '../backup.js'
import { describeQuarantined, namespaceEngramId, namespacePackEngrams, packEngramId } from '../engrams.js'
import { type LoadedPack } from '../packs/load.js'
import { computeQueryHash, mintedIdsWithPrefix, readHistoryForEngram } from '../history.js'
import type { Plur } from '../index.js'
import { logger } from '../logger.js'
import { withoutRemoteOnlyQueued } from '../remote-only-rows.js'
import {
    admitServerRow, stampStoreRow, withoutShadowingRows
} from '../remote-recall.js'
import { guardPackRows } from '../packs/load-guard.js'
import { type ProjectedPackMembership, isPackProjected, projectedPackMembership } from '../packs/projection.js'
import { registeredPackState, warnPackRegistryOnce } from '../packs/registered.js'
import {
  isPackRowVisibleInRemoteOnly,
  isSafeContainedFile,
  loadProjectedPackRows,
  packProjectionsPath,
} from './pack-projection.js'
import type { StoreEntry } from '../schemas/config.js'
import type { Engram } from '../schemas/engram.js'
import { ATTRIBUTION_UNIDENTIFIED } from '../schemas/engram.js'
import { isScopeWithin } from '../scope-util.js'
import { recordSeenOnServer, seenOnServer } from '../seen-on-server.js'
import { buildSessionManifest, verifySessionManifest, type ManifestVerification, type SessionManifest } from '../session-manifest.js'
import type { PrimaryStore } from '../store/primary-store.js'
import { ReadonlyStoreError, ReadonlyStoreGuard } from '../store/readonly-store-guard.js'
import { RemoteOnlyStoreGuard } from '../store/remote-only-store-guard.js'
import { RemoteHttpError } from '../store/remote-store.js'
import { REMOTE_GUARD_BUDGET_MS, REMOTE_PROBE_TIMEOUT_MS } from './helpers.js'
import { type CollisionProbe } from './types.js'
import { DEFAULT_INJECTION_BUDGET } from '../schemas/config.js'
import { scopeArg } from '../shell.js'
import { tidyStoreFiles } from '../store-upkeep.js'
import { runMigrationsAsync } from '../migrations/runner.js'
import { resolveFolderPolicy as _resolveFolderPolicy } from '../folders.js'

export { SharedFileStore }

/**
 * A memory file other than the primary store: a project's `.plur/engrams.yaml`
 * or a path the user registered. Such a file is usually committed and shared,
 * so a memory is written to it without its extension slots (EXT-10).
 */
class SharedFileStore extends YamlPrimaryStore {
  constructor(path: string, private readonly home: string) { super(path) }

  override async save(engrams: Engram[], opts?: Parameters<YamlPrimaryStore['save']>[1]): Promise<void> {
    const known = knownExtensionNames(this.home)
    await super.save(engrams.map(e => withoutExtensionSlots(e, known)), opts)
  }
}

export interface StoreIoMethods {
  /** Invalid local store records held back from reads (empty in a remote-only folder). */
  quarantinedEngrams(): Promise<Array<{ id?: string; file: string; reason: string }>>

  /** Record a recall event for the session manifest (IDs and query hash only; never query text). */
  recordRecall(input: { session_id?: string; ids: readonly string[]; query: string; source?: 'recall' | 'recall_hybrid'; injection_id?: string }): boolean

  /** Build the local, offline session memory manifest with verifiable engram hashes. */
  sessionManifest(sessionId: string, opts?: { checkpoint?: SessionManifest['checkpoint'] }): Promise<SessionManifest>

  /** Where session manifests are anchored (`off` unless enabled). */
  receiptsConfig(): { store: 'off' | 'swarm'; gateway_url?: string; stamp_id?: string }

  /** Re-hash every engram listed in `manifest` against this store. */
  verifyManifest(manifest: SessionManifest, opts?: { allowMissing?: boolean }): Promise<ManifestVerification>

  /** @internal */ _resolveBackend(): BackendSelection
  /** @internal */ _postgresUrl(): string | undefined

  /** Return how this instance's storage tier was chosen (tier, reason, count estimate, and `wanted` if capped). */
  backendSelection(): BackendSelection

  /** @internal */ _autoPurgeLegacyTensions(startDir: string): Promise<void>
  /** @internal */ _migrateOnOpen(startDir: string): Promise<void>
  /** @internal */ _openingUpkeep(startDir: string): Promise<void>
  /** @internal */ _loadAllEngrams(): Promise<Engram[]>
  /** @internal */ _writeDedupCorpus(scope: string): Promise<Engram[]>
  /** @internal Read corpus for recall/inject; in a remote-only folder, never includes the personal store. */
  _readCorpus(): Promise<Engram[]>
  /** @internal Installed packs keyed by pack ID ({@link packEngramId}), never the author's ID. */
  _loadInstalledPacks(): LoadedPack[]
  /** @internal */ _loadSecondaryAndPacks(opts?: { remoteOnlyScope?: string | null; excludeProjected?: { ids: Set<string>; packs: Set<string> } }): Promise<Engram[]>
  /** @internal */ _loadCached(path: string): Promise<Engram[]>
  /** @internal */ _remoteCacheAnswer(store: StoreEntry, serverId: string): 'present' | 'absent' | 'unknown'
  /** @internal */ _hasUrlStore(): boolean
  /** @internal */ _probeIdCollisions(id: string, opts?: { skipLive?: boolean }): Promise<CollisionProbe[]>
  /** @internal */ _idSeenRemotely(id: string): string | null
  /** @internal */ _rejectedTokenRefusal(p: CollisionProbe, id: string, evidence: string, verb: string, localHint: string): Error
  /** @internal */ _noteSeenOnServer(entries: Array<{ id: string; scope: string }>): void
  /** @internal */ _noteSeenRows(rows: readonly Engram[], allRemote?: boolean): void
  /** @internal */ _isScopeMoveIntoRemote(localScope: string, targetScope: string): boolean
  /** @internal */ _cachedTwinEvidence(id: string): string | null
  /** @internal */ _scopeMoveRefusal(updated: Engram, localScope: string, twin: string): Error
  /** @internal */ _rejectedTokenWarning(p: CollisionProbe, id: string, acted: string): string
  /** @internal */ _decideForgetProbes(id: string, probes: CollisionProbe[], warnings: string[]): void
  /** @internal */ _decideFeedbackProbes(id: string, probes: CollisionProbe[], warnings: string[]): void
  /** @internal */ _loadRemoteCached(store: StoreEntry): Engram[]
  /** @internal */ _writeEngrams(path: string, engrams: Engram[], opts?: { allowShrink?: boolean }): Promise<void>
  /** @internal */ _appendEngram(corpus: Engram[], engram: Engram): Promise<void>
  /** @internal */ _loadTargeted(ids: string[]): Promise<Engram[]>
  /** @internal */ _updateEngrams(corpus: Engram[], changed: Engram[]): Promise<void>
  /** @internal Refuse every mutator with {@link ReadonlyStoreError} before any routing when opened read-only. */
  _assertWritable(): void
  /** @internal */ _maybeDailyBackup(path: string): void
  /** @internal */ _mintedTodayIds(): string[]
  /** @internal */ _rememberMintedId(id: string): void
  /** @internal */ _storeAt(path: string): PrimaryStore
  /** @internal */ _idsInUse(): Promise<string[]>

  /** Configured `injection_budget` (default `DEFAULT_INJECTION_BUDGET`, 4,000). */
  injectionBudget(): number
}

export const storeIoMethods: StoreIoMethods & ThisType<Plur> = {
  async quarantinedEngrams(): Promise<Array<{ id?: string; file: string; reason: string }>> {
    if (this._remoteOnly) return []
    await this._loadAllEngrams()
    const files = [this.paths.engrams, ...(this.config.stores ?? []).flatMap(s => (s.path && !s.url ? [s.path] : []))]
    return [...new Set(files)].flatMap(file => describeQuarantined(file).map(q => ({ ...q, file })))
  },

  recordRecall(input: { session_id?: string; ids: readonly string[]; query: string; source?: 'recall' | 'recall_hybrid'; injection_id?: string }): boolean {
    if (!input.session_id || input.ids.length === 0) return false
    return this._appendHistory({
      event: 'recall_returned',
      engram_id: '',
      timestamp: this._now().toISOString(),
      data: {
        ids: [...input.ids],
        query_hash: computeQueryHash(input.query),
        source: input.source ?? 'recall',
        session_id: input.session_id,
        ...(input.injection_id ? { injection_id: input.injection_id } : {}),
      },
    })
  },

  async sessionManifest(sessionId: string, opts?: { checkpoint?: SessionManifest['checkpoint'] }): Promise<SessionManifest> {
    return buildSessionManifest({
      root: this.paths.root,
      sessionId,
      actor: this._configuredIdentity() ?? ATTRIBUTION_UNIDENTIFIED,
      engrams: await this._loadAllEngrams(),
      checkpoint: opts?.checkpoint,
    })
  },

  receiptsConfig(): { store: 'off' | 'swarm'; gateway_url?: string; stamp_id?: string } {
    const r = (this.config as { receipts?: { store?: 'off' | 'swarm'; gateway_url?: string; stamp_id?: string } }).receipts
    return {
      store: r?.store === 'swarm' ? 'swarm' : 'off',
      ...(r?.gateway_url ? { gateway_url: r.gateway_url } : {}),
      ...(r?.stamp_id ? { stamp_id: r.stamp_id } : {}),
    }
  },

  async verifyManifest(manifest: SessionManifest, opts?: { allowMissing?: boolean }): Promise<ManifestVerification> {
    return verifySessionManifest(manifest, await this._loadAllEngrams(), opts)
  },

  _resolveBackend(): BackendSelection {
    return resolveBackendTier({
      env: process.env.PLUR_BACKEND,
      config: (this.config as { backend?: string }).backend,
      engramCount: this._primaryStore.estimateCount?.() ?? 0,
      postgresConfigured: Boolean(this._postgresUrl()),
    })
  },

  _postgresUrl(): string | undefined {
    const env = process.env.PLUR_POSTGRES_URL
    if (env) return env
    return (this.config as { postgres?: { url?: string } }).postgres?.url
  },

  backendSelection(): BackendSelection {
    return this._backendSelection
  },

  async _openingUpkeep(startDir: string): Promise<void> {
    if (this._readonly) return
    try {
      // As for the purge below: no memory is touched from a folder where it is
      // off, nor by an instance its caller binds to a remote-only folder.
      if (this._startFolderOff(startDir)) return
      await Promise.resolve()
      if (this._boundFolder) return
      if (this._autoMigrate) await this._migrateOnOpen(startDir)
      await tidyStoreFiles(this.paths.engrams, { home: true })
      for (const s of this.config.stores ?? []) {
        if (s.path && !s.url && !s.readonly && fs.existsSync(s.path)) await tidyStoreFiles(s.path)
      }
    } catch (err) {
      logger.warning(`[plur] opening clean-up failed: ${(err as Error).message}`)
    }
  },

  async _migrateOnOpen(startDir: string): Promise<void> {
    // A remote-only folder does not use the personal store, and a store that
    // is not a YAML file here is migrated by whoever runs it.
    if (_resolveFolderPolicy(resolve(startDir), { root: this.paths.root, readOnly: true }).mode === 'remote-only') return
    if (this._primaryStore.kind !== 'yaml') return
    // Nothing saved yet: a new home is not given files just for opening it.
    if (!fs.existsSync(this._primaryStore.location ?? this.paths.engrams) && !this.config.stores?.some(s => s.path)) return
    dropOldQuotesOnce(this.paths.root)
    try {
      const { applied, schema_version, backup_path, stores } = await runMigrationsAsync(this._primaryStore.location ?? this.paths.engrams, this.paths.config)
      if (applied.length > 0) logger.info(`[plur] store migrated to schema ${schema_version}${backup_path ? `; the previous version is in ${backup_path}` : ''}`)
      for (const s of stores) if (s.status === 'migrated') logger.info(`[plur] store ${s.path} migrated to schema ${schema_version}`)
      if (applied.length > 0 || stores.some(s => s.status === 'migrated')) await this._syncIndex()
    } catch (err) {
      logger.warning(`[plur] the store was not migrated and is used as it is: ${(err as Error).message}. \`plur migrate status\` shows its state.`)
    }
  },

  async _autoPurgeLegacyTensions(startDir: string): Promise<void> {
    // A read-only instance must not run a write migration — and must not stamp
    // the sentinel either, or the purge would be recorded as done without ever
    // having happened. Left for the next writable instance to perform.
    if (this._readonly) return
    const sentinel = join(this.paths.root, '.tensions-purged')
    if (fs.existsSync(sentinel)) return
    // Starting in a folder where memory is off touches no memory: the
    // migration reads every store and stamps the sentinel, so it is left,
    // unstamped, for the next start outside that folder.
    if (this._startFolderOff(startDir)) return
    // After the constructor's caller had its turn to bind the instance: a
    // remote-only binding then refuses the purge, and it
    // is left for the next unbound instance.
    await Promise.resolve()
    if (this._boundFolder) return
    try {
      const result = await this.purgeTensions()
      if (result.purged_count > 0) {
        logger.info(`[plur] Auto-purged ${result.purged_count} legacy tension refs from ${result.engrams_modified} engrams across ${result.stores_cleaned} stores`)
      }
      fs.writeFileSync(sentinel, new Date().toISOString() + '\n', { encoding: 'utf8', mode: newFileMode(sentinel) })
    } catch {
      // Non-fatal — purge will retry next startup
    }
  },

  async _loadAllEngrams(): Promise<Engram[]> {
    // remote-only: the folder's queued saves (the guarded primary store shows
    // only those) plus its read corpus — never a personal url store's cache.
    if (this._remoteOnly) return [...(await this._loadCached(this.paths.engrams)), ...(await this._readCorpus())]
    const primary = await this._loadCached(this.paths.engrams)
    const projected = await loadProjectedPackRows(this)
    const excludeProjected = projectedPackMembership(projected)
    // Unbound, a queued remote-only save is not read at all: it is another folder's team memory, waiting to be delivered, and
    // reading it would hand it to recall, dedup, tensions or a model here.
    // The outbox, flush, forget and update reach it through the primary store.
    return withoutShadowingRows(withoutRemoteOnlyQueued([...primary, ...projected, ...(await this._loadSecondaryAndPacks({ excludeProjected }))]))
  },

  async _writeDedupCorpus(scope: string): Promise<Engram[]> {
    if (!this._remoteOnly) return await this._loadAllEngrams()
    // Only rows QUEUED for delivery to this scope: a
    // primary row that merely carries the team scope may be private, written
    // before the store existed, or have had its delivery cancelled — it is
    // personal memory, and a team save must never be absorbed into it.
    // (An explicitly private write never carries `_outbox`: it is kept local
    // by design — so requiring the queue marker excludes it too.)
    const queued = (await this._loadCached(this.paths.engrams)).filter(e => e.scope === scope &&
      !!(e as any).structured_data?._outbox)
    return [...queued, ...(await this._readCorpus())]
  },

  async _readCorpus(): Promise<Engram[]> {
    if (!this._remoteOnly) return await this._loadAllEngrams()
    if (this._remoteOnly.blocked) return []
    // A scope that is not a deliverable team scope (a hand-written `user:`
    // one) reads global packs only.
    const ro = this._remoteOnly.scope
    const deliverableScope = ro && this._isDeliverableTeamScope(ro) ? ro : null
    const allProjected = await loadProjectedPackRows(this, { allowRemoteOnly: true })
    // Track membership across ALL projected rows before scope-filtering so
    // forgotten or foreign-scoped packs never fall back to raw disk files.
    const excludeProjected = projectedPackMembership(allProjected)
    const visibleProjected = allProjected.filter(e => isPackRowVisibleInRemoteOnly(e, deliverableScope))
    return withoutShadowingRows([
      ...visibleProjected,
      ...(await this._loadSecondaryAndPacks({
        remoteOnlyScope: deliverableScope,
        excludeProjected,
      })),
    ])
  },

  _loadInstalledPacks(): LoadedPack[] {
    // Only packs a registry row admits (#2093); an unreadable registry loads none.
    const { packs, registry, registry_error } = registeredPackState(this.paths.packs)
    if (registry_error) warnPackRegistryOnce(registry_error)
    if (packs.length === 0) return []
    const extraReservedKeys = knownExtensionNames(this.paths.root)
    return packs.map(pack => {
      const allowInjection = registry.some(r => r.dir === pack.dir && r.injection_allowed === true)
      const rows = guardPackRows(pack.engrams, join(this.paths.packs, pack.dir!, 'engrams.yaml'), {
        allowInjection,
        extraReservedKeys,
      })
      return { ...pack, engrams: namespacePackEngrams(rows, pack.manifest.name) }
    })
  },

  async _loadSecondaryAndPacks(opts?: { remoteOnlyScope?: string | null; excludeProjected?: ProjectedPackMembership }): Promise<Engram[]> {
    // remote-only: only the url store(s) serving the folder's team scope — no
    // secondary file store, which is this machine's disk like the primary.
    const remoteOnly = opts !== undefined && 'remoteOnlyScope' in opts
    const stores = (this.config.stores ?? []).filter(s => !remoteOnly || (!!s.url && s.scope === opts!.remoteOnlyScope))
    const all: Engram[] = []
    for (const store of stores) {
      const storeEngrams = store.url
        ? this._loadRemoteCached(store)
        : await this._loadCached(store.path!)
      for (const e of storeEngrams) {
        // Scope validation, segment-aware: a sibling that is a
        // mere string-prefix of the store scope (group:plur/eng-private under a
        // group:plur/eng store) must NOT load.
        if (e.scope !== 'global' && !isScopeWithin(e.scope, store.scope)) {
          logger.debug(`Skipping engram ${e.id} from store ${store.scope}: scope mismatch (${e.scope})`)
          continue
        }

        // The same stamp as the remote recall leg: drop `_`-prefixed keys the
        // row ships (a forged `_pack` would make a store row pass as pack
        // content), narrow `global` to the store scope, and namespace the id
        // IDEMPOTENTLY, so one row gets the same id here as on the recall leg.
        // A server's row also loses the authority only the owner gives.
        const cloned = (store.url ? admitServerRow(e, store.scope) : stampStoreRow(e, store.scope)) as any
        // Which store served the row, not just its scope: several stores may
        // share one scope (a url store and a path store both load), and
        // delivery reporting must classify by the one that held the row. A
        // boolean (`_fromRemoteStore`), not the url: every field of a loaded row is
        // content-scanned on the explicit-update path, and a url is not content.
        if (store.url) this._heldBy.set(cloned, store.url)
        all.push(cloned)
      }
    }

    // Include unprojected pack engrams so legacy disk packs remain searchable via recall.
    // Packs already projected into the primary store (active or retired) come from primary.
    const packs = this._loadInstalledPacks()
    const projected = opts?.excludeProjected
    for (const pack of packs) {
      if (isPackProjected(projected, pack.manifest.name, pack.dir)) continue
      for (const e of pack.engrams) {
        if (e.status !== 'active') continue
        if (projected?.ids.has(e.id)) continue
        if (remoteOnly && !isPackRowVisibleInRemoteOnly(e, opts!.remoteOnlyScope ?? null)) continue
        // `_loadInstalledPacks` already dropped loader markers the row shipped
        // and defused its text (`guardPackRows`); only this loader stamps `_pack`.
        all.push({ ...e, _pack: pack.manifest.name } as Engram)
      }
    }

    // A queued remote-only save held in a secondary file store is never a
    // candidate either: same rule as the primary.
    return withoutRemoteOnlyQueued(all)
  },

  async _loadCached(path: string): Promise<Engram[]> {
    return await this._storeAt(path).loadCached()
  },

  _remoteCacheAnswer(store: StoreEntry, serverId: string): 'present' | 'absent' | 'unknown' {
    const driver = this._getRemoteDriver({ url: store.url!, token: store.token, scope: store.scope })
    const view = driver as unknown as { cache: { ts: number; engrams: Engram[] } | null; ttlMs?: number }
    const cache = view.cache
    if (!cache || cache.engrams.length === 0) return 'unknown'
    if (cache.engrams.some(e => e.id === serverId)) return 'present'
    const ttl = typeof view.ttlMs === 'number' ? view.ttlMs : 60_000
    const age = Date.now() - cache.ts
    return cache.ts > 0 && age >= 0 && age < ttl ? 'absent' : 'unknown'
  },

  _hasUrlStore(): boolean {
    return (this.config.stores ?? []).some(s => !!s.url)
  },

  async _probeIdCollisions(id: string, opts?: { skipLive?: boolean }): Promise<CollisionProbe[]> {
    const out: CollisionProbe[] = []
    const deadline = Date.now() + REMOTE_GUARD_BUDGET_MS
    for (const entry of (this.config.stores ?? [])) {
      if (!entry.url) continue
      // remote-only: a personal or non-team url store is out of reach.
      if (this._remoteOnly && !this._remoteOnlyWalkAllows(entry.scope)) continue
      const scope = entry.scope ?? entry.url
      const serverId = this._stripRemotePrefix(id, entry.scope)
      const peek = this._remoteCacheAnswer(entry, serverId)
      if (peek !== 'unknown') { out.push({ scope, url: entry.url, outcome: peek }); continue }
      if (opts?.skipLive) { out.push({ scope, url: entry.url, outcome: 'absent' }); continue }
      // A server this folder sends nothing to on its own is not asked about a
      // bare id either: what this machine already knows decides.
      if (this._withholdsServer(entry.url)) {
        const seen = this._idSeenRemotely(id)
        out.push(seen ? { scope, url: entry.url, outcome: 'unreachable', detail: `not contacted from this folder, and ${seen}` } : { scope, url: entry.url, outcome: 'absent' })
        continue
      }
      const left = deadline - Date.now()
      if (left <= 0) {
        out.push({ scope, url: entry.url, outcome: 'unreachable', detail: `the ${REMOTE_GUARD_BUDGET_MS}ms probe budget was spent before reaching it` })
        continue
      }
      try {
        const driver = this._getRemoteDriver({ url: entry.url, token: entry.token, scope: entry.scope })
        // The team store's host may also hold personal rows under the same token:
        // act on a bare id only when its row there is in a team scope.
        if (this._remoteOnly && !(await this._remoteRowOwnedByTeam(driver, serverId))) continue
        // existsById, NOT getById: getById returns null for a dead network
        // exactly as for a genuine 404 — the silent "no" this must refuse.
        const exists = await driver.existsById(serverId, { signal: AbortSignal.timeout(Math.min(REMOTE_PROBE_TIMEOUT_MS, left)) })
        out.push({ scope, url: entry.url, outcome: exists ? 'present' : 'absent' })
      } catch (err) {
        const status = err instanceof RemoteHttpError ? err.status : undefined
        out.push({
          scope, url: entry.url,
          outcome: status === 401 || status === 403 ? 'auth_rejected' : 'unreachable',
          detail: (err as Error).message,
        })
      }
    }
    return out
  },

  _idSeenRemotely(id: string): string | null {
    const seen = seenOnServer(this.paths.root, id)
    if (seen) return `this machine has seen ${id} on the server for "${seen.scope}" (${new Date(seen.at).toISOString().slice(0, 10)})`
    try {
      for (const ev of readHistoryForEngram(this.paths.root, id)) {
        const d = (ev as { data?: { routed_to?: string; outbox?: boolean; outbox_flush?: boolean } }).data
        // Events keyed by the LOCAL id are not evidence that the local id
        // names a server engram: a rescope logs the local
        // source (its server copy is `new_id`), and an outbox flush logs the
        // local row it delivered (the server id is in the seen record).
        const ev_ = (ev as { event?: string }).event
        if (ev_ === 'engram_rescoped' || d?.outbox_flush === true) continue
        if (d?.routed_to === 'remote' && d.outbox !== true) {
          return `this machine's history records ${id} as an engram on a server (${(ev as { event?: string }).event ?? 'event'})`
        }
      }
    } catch { /* history unreadable — keep looking */ }
    for (const [localId, entry] of Object.entries(this._readOutboxIdMap())) {
      if (entry?.server_id === id) return `the outbox delivered ${localId} to a server as ${id}`
    }
    for (const entry of (this.config.stores ?? [])) {
      if (!entry.url) continue
      const serverId = this._stripRemotePrefix(id, entry.scope)
      if (this._loadRemoteCached(entry).some(e => e.id === serverId)) {
        return `rows cached from "${entry.scope ?? entry.url}" include ${serverId}`
      }
    }
    return null
  },

  _rejectedTokenRefusal(p: CollisionProbe, id: string, evidence: string, verb: string, localHint: string): Error {
    return new Error(
      `Cannot safely ${verb} "${id}": remote scope "${p.scope}" rejected this machine's token (${p.detail ?? 'HTTP 401/403'}), `
      + `so it could not be checked, and ${evidence} — this id may name that store's engram, not the local one. `
      + `If you mean the LOCAL engram: ${localHint}. `
      + `To reach the remote one, refresh the token for ${p.scope} (check it with \`plur login --status\`).`,
    )
  },

  _noteSeenOnServer(entries: Array<{ id: string; scope: string }>): void {
    recordSeenOnServer(this.paths.root, entries)
  },

  _noteSeenRows(rows: readonly Engram[], allRemote = false): void {
    const out: Array<{ id: string; scope: string }> = []
    for (const r of rows) {
      const x = r as { _originalId?: unknown; _storeScope?: unknown; _fromRemoteStore?: unknown; scope: string }
      if (typeof x._originalId !== 'string') continue
      // Live remote-recall rows are remote by construction; among loaded rows
      // only the loader's `_fromRemoteStore` marker says so (a path store can
      // share a scope with a url store).
      if (!allRemote && x._fromRemoteStore !== true) continue
      out.push({ id: x._originalId, scope: typeof x._storeScope === 'string' ? x._storeScope : x.scope })
    }
    if (out.length > 0) this._noteSeenOnServer(out)
  },

  _isScopeMoveIntoRemote(localScope: string, targetScope: string): boolean {
    return targetScope !== localScope && this._isRemoteBackedScope(targetScope) && !this._isRemoteBackedScope(localScope)
  },

  _cachedTwinEvidence(id: string): string | null {
    for (const entry of (this.config.stores ?? [])) {
      if (!entry.url) continue
      if (this._remoteCacheAnswer(entry, this._stripRemotePrefix(id, entry.scope)) === 'present') {
        return `remote scope "${entry.scope ?? entry.url}" holds an engram with this id`
      }
    }
    return this._idSeenRemotely(id)
  },

  _scopeMoveRefusal(updated: Engram, localScope: string, twin: string): Error {
    return new Error(
      `Ambiguous engram ID "${updated.id}": the local engram with this id is in "${localScope}", the row passed is in `
      + `"${updated.scope}", and ${twin}. Nothing was written. To update the remote engram, pass its namespaced id `
      + `(${namespaceEngramId(updated.id, updated.scope)}); to move the local one there, use rescope.`,
    )
  },

  _rejectedTokenWarning(p: CollisionProbe, id: string, acted: string): string {
    return `Remote scope "${p.scope}" rejected this machine's token (${p.detail ?? 'HTTP 401/403'}), so it could not ` +
      `be checked for another engram with id ${id}; ${acted} the LOCAL engram. The token for ${p.scope} is expired, ` +
      `revoked or lacks access — check it with \`plur login --status\` and refresh it in config.yaml.`
  },

  _decideForgetProbes(id: string, probes: CollisionProbe[], warnings: string[]): void {
    for (const p of probes) {
      if (p.outcome === 'present') {
        throw new Error(
          `Ambiguous engram ID "${id}": exists in both the local store and remote scope "${p.scope}". `
          + `Retiring is destructive and irreversible from here, so it will not guess. `
          + `To retire the local engram: \`plur forget ${id} --scope primary\` (MCP: scope: "primary"). `
          + `To retire the remote one: --scope ${scopeArg(p.scope) ?? '<scope>'} (MCP: scope: "${p.scope}").`,
        )
      }
      if (p.outcome === 'unreachable') {
        throw new Error(
          `Cannot safely retire "${id}": remote scope "${p.scope}" could not be reached to rule out an id `
          + `collision (${p.detail ?? 'no answer'}). Retiring is destructive and irreversible from here, so it will `
          + `not guess. To retire the local engram without consulting the remote: `
          + `\`plur forget ${id} --scope primary\` (MCP: scope: "primary").`,
        )
      }
      if (p.outcome === 'auth_rejected') {
        const evidence = this._idSeenRemotely(id)
        if (evidence) throw this._rejectedTokenRefusal(p, id, evidence, 'retire', `\`plur forget ${id} --scope primary\` (MCP: scope: "primary")`)
        warnings.push(this._rejectedTokenWarning(p, id, 'retired'))
      }
    }
  },

  _decideFeedbackProbes(id: string, probes: CollisionProbe[], warnings: string[]): void {
    for (const p of probes) {
      if (p.outcome === 'present') {
        throw new Error(
          `Ambiguous engram ID "${id}": exists in both the local store and remote scope "${p.scope}". `
          + `To rate the local engram: \`plur feedback ${id} <signal> --scope primary\` (MCP: scope: "primary"). `
          + `To rate the remote one: --scope ${scopeArg(p.scope) ?? '<scope>'} (MCP: scope: "${p.scope}").`,
        )
      }
      if (p.outcome === 'auth_rejected') {
        const evidence = this._idSeenRemotely(id)
        if (evidence) throw this._rejectedTokenRefusal(p, id, evidence, 'rate', `\`plur feedback ${id} <signal> --scope primary\` (MCP: scope: "primary")`)
        const w = this._rejectedTokenWarning(p, id, 'rated')
        warnings.push(w)
        logger.warning(`[plur] ${w}`)
      }
      if (p.outcome === 'unreachable') {
        const w = `Remote scope "${p.scope}" could not be reached to rule out another engram with id ${id} `
          + `(${p.detail ?? 'no answer'}) — rated the LOCAL engram unverified. Pass --scope primary (MCP: scope: "primary") `
          + `to skip this check, or --scope ${scopeArg(p.scope) ?? '<scope>'} if you meant the remote one.`
        warnings.push(w)
        logger.warning(`[plur] ${w}`)
      }
    }
  },

  _loadRemoteCached(store: StoreEntry): Engram[] {
    const driver = this._getRemoteDriver({ url: store.url!, token: store.token, scope: store.scope })
    // Synchronously read whatever the driver currently has cached — no
    // background refresh.
    const cached = (driver as unknown as { cache: { engrams: Engram[] } | null }).cache
    return cached?.engrams ?? []
  },

  async _writeEngrams(path: string, engrams: Engram[], opts?: { allowShrink?: boolean }): Promise<void> {
    const store = this._storeAt(path)
    // Backend-independent floor: refuse an undeclared empty whole-corpus save. On Postgres
    // it would become an unqualified `DELETE FROM engrams`, and the YAML shrink guard
    // only covers YAML. Legitimate emptying (`compact`, `forget`, outbox handoff, pack
    // uninstall) declares `allowShrink`. (A remote-only binding restores hidden rows itself.)
    if (!opts?.allowShrink && engrams.length === 0 && !this._activeBinding()) {
      throw new Error(
        `[plur] refusing to write an empty corpus to ${path}.\n` +
        `A store write replaces the whole corpus, so this would delete every engram in it. ` +
        `Operations that legitimately empty a store declare it; this one did not, which means the ` +
        `caller most likely read the store as empty when it is not.\n` +
        `If the store really should be emptied, use the operation that says so (compact/forget).`,
      )
    }
    await store.save(engrams, opts)
  },

  async _appendEngram(corpus: Engram[], engram: Engram): Promise<void> {
    corpus.push(engram)
    if (this._primaryStore.append) {
      await this._primaryStore.append(engram)
    } else {
      await this._writeEngrams(this.paths.engrams, corpus)
    }
  },

  async _loadTargeted(ids: string[]): Promise<Engram[]> {
    const store = this._primaryStore
    return store.loadByIds && store.updateMany
      ? await store.loadByIds(ids)
      : await store.load()
  },

  async _updateEngrams(corpus: Engram[], changed: Engram[]): Promise<void> {
    if (changed.length === 0) return
    const gone = withdrawMoves(readMoves(this.paths.root), changed, this._now().toISOString())
    if (this._primaryStore.updateMany) {
      await this._primaryStore.updateMany(changed)
    } else {
      await this._writeEngrams(this.paths.engrams, corpus)
    }
    for (const g of gone) forgetMove(this.paths.root, g.id, g.keys)
  },

  _assertWritable(): void {
    if (this._readonly) throw new ReadonlyStoreError()
  },

  _maybeDailyBackup(path: string): void {
    if (this._readonly) return
    if (path !== this.paths.engrams) return
    if (this._primaryStore.kind !== 'yaml') return
    // Snapshot the file the store ACTUALLY owns, not the conventional path:
    // an injected store's corpus may live elsewhere.
    const target = this._primaryStore.location ?? path
    try {
      maybeDailyBackup(this.paths.root, target)
    } catch {
      /* maybeDailyBackup already logs; a backup must never fail a write */
    }
  },

  _mintedTodayIds(): string[] {
    const day = this._now().toISOString().slice(0, 10)
    // Cached per process, keyed on the DAY (allocation is per-day), so learn() does not
    // re-parse history.jsonl on every write. Missing other processes' ids is safe: the
    // always-fresh corpus scan still sees their engrams. Ids minted here are added below.
    if (this._mintedCache?.day !== day) {
      this._mintedCache = {
        day,
        ids: new Set(mintedIdsWithPrefix(this.paths.root, day.slice(0, 7), [
          `ENG-${day}-`,
          `ENG-${day.slice(0, 4)}-${day.slice(5, 7)}${day.slice(8, 10)}-`,
        ])),
      }
    }
    return [...this._mintedCache.ids]
  },

  _rememberMintedId(id: string): void {
    const day = this._now().toISOString().slice(0, 10)
    if (this._mintedCache?.day === day) this._mintedCache.ids.add(id)
  },

  _storeAt(path: string): PrimaryStore {
    if (path === this.paths.engrams) return this._primaryStore
    let store = this._secondaryStores.get(path)
    if (!store) {
      store = new SharedFileStore(path, this.paths.root)
      // Read-only instances guard SECONDARY stores too: forget/feedback/
      // recurrence on a store engram write through `_storeAt(storeInfo.path)`,
      // not through the primary store, so wrapping only the primary would leave
      // every `stores:` file writable from a "read-only" engine.
      if (this._readonly) store = new ReadonlyStoreGuard(store)
      this._secondaryStores.set(path, store)
    }
    // remote-only: personal secondary file stores are invisible and unwritable.
    // `packs/projected-engrams.yaml` holds installed pack projections (not personal memory),
    // so remote-only may read it read-only to honour pack lifecycle/forgets without falling back to raw disk artifacts.
    const ro = this._activeBinding()
    if (!ro) return store
    return path === packProjectionsPath(this) && isSafeContainedFile(this.paths.packs, path)
      ? new ReadonlyStoreGuard(store)
      : new RemoteOnlyStoreGuard(store, ro, false)
  },

  async _idsInUse(): Promise<string[]> {
    const minted = this._mintedTodayIds()
    if (!this._remoteOnly) return minted
    return [...minted, ...(await this._basePrimaryStore.loadCached()).map(e => e.id)]
  },

  injectionBudget(): number {
    return this.config.injection_budget ?? DEFAULT_INJECTION_BUDGET
  },
}
