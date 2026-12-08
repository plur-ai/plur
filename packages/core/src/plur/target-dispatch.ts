import { namespaceEngramId } from '../engrams.js'
import { Plur } from '../index.js'
import { logger } from '../logger.js'
import type { StoreEntry } from '../schemas/config.js'
import type { Engram } from '../schemas/engram.js'
import { assertScopeNamesATarget, isLocalOnlyScope } from '../scope-target.js'
import { resolveScopeTarget } from '../store-resolver.js'
import { normalizeEndpointUrl, RemoteStore } from '../store/remote-store.js'
import { REMOTE_PROBE_TIMEOUT_MS } from './helpers.js'
import type { CollisionProbe } from './types.js'

export interface PrimaryRowMutation<T> {
  write: boolean
  result: T
  replacement?: Engram
  afterWrite?: () => void | Promise<void>
}

export interface SecondaryStoreMatch {
  path: string
  readonly: boolean
  originalId: string
}

/**
 * Per-entry remote target handle for a single mutation pass.
 * Caches `driver.getById(serverId)` and `driver.probeById(serverId)` so
 * ownership, scope-boundary, readonly, lock, privacy, and extension checks
 * share one HTTP lookup instead of issuing sequential duplicate GETs.
 */
export interface RemoteTargetHandle {
  readonly entry: StoreEntry
  readonly driver: RemoteStore
  readonly serverId: string
  readonly isNamespaced: boolean
  getRow(): Promise<Engram | null>
  hasFetchedRow(): boolean
  probeOwnership(): Promise<'owned' | 'absent' | 'unknown'>
  isTeamOwned(): Promise<boolean>
  checkRowAccess(verb: string, opts?: { eagerRow?: boolean }): Promise<'ok' | 'other-store' | 'unverified'>
}

export interface TargetDispatchMethods {
  /** Validate an explicit scope option and reload config if changed on disk. */
  /** @internal */
  _validateExplicitScope(scope: string | undefined, caller: string): string | undefined

  /**
   * Resolve an explicit non-primary scope to a single URL store entry, or
   * validate that it names a local/path target before falling through.
   * For `pinOnly`, requires a writable URL store (readonly stores never receive
   * pin PATCHes and two writable servers claiming the scope are refused).
   */
  /** @internal */
  _resolveScopedRemoteTarget(
    scope: string | undefined,
    opts: { outcome: string; action: string; localAction: string; pinOnly?: boolean },
  ): StoreEntry | undefined

  /**
   * Guard before the remote store walk: an explicit local-family scope or a
   * scope the resolver keeps local never falls through to remote stores.
   */
  /** @internal */
  _assertScopeAllowsRemoteWalk(id: string, targetScope: string | undefined): void

  /**
   * Run the collision probe OUTSIDE the primary store lock when an unqualified
   * id matches a live local row and URL stores are configured.
   */
  /** @internal */
  _probePrimaryCollisionBeforeLock(
    id: string,
    opts: {
      targetScope?: string
      skipLive?: boolean
      onlyIf?: (row: Engram) => boolean
      decide: (probes: CollisionProbe[]) => void
    },
  ): Promise<boolean>

  /** Interpret collision probes for `setPinned`. */
  /** @internal */
  _decidePinProbes(id: string, pinned: boolean, probes: CollisionProbe[]): void

  /**
   * Execute a locked read-modify-write on a single primary-store row.
   * Returns `null` when the row is absent or the callback declines.
   */
  /** @internal */
  _mutatePrimaryRow<T>(
    id: string,
    mutate: (ctx: { engrams: Engram[]; engram: Engram; index: number }) => Promise<PrimaryRowMutation<T> | null> | PrimaryRowMutation<T> | null,
    opts?: { loadAll?: boolean },
  ): Promise<T | null>

  /**
   * Execute a locked read-modify-write on a secondary file-backed store row.
   * Throws `readonlyError` when the matched secondary store is readonly.
   * Returns `true` when the row was found and handled (mutated or noop).
   */
  /** @internal */
  _mutateSecondaryRow(
    id: string,
    opts: {
      readonlyError: string
      mutate: (ctx: { engram: Engram; storeInfo: SecondaryStoreMatch; storeEngrams: Engram[] }) => Promise<'mutated' | 'noop'> | 'mutated' | 'noop'
      afterWrite?: (engram: Engram, storeInfo: SecondaryStoreMatch) => void | Promise<void>
    },
  ): Promise<boolean>

  /** True when another configured URL store on the same endpoint is readonly. */
  /** @internal */
  _hasSameHostReadonlyStore(entry: StoreEntry): boolean

  /** Open a cached remote target handle for one URL store entry. */
  /** @internal */
  _openRemoteTarget(entry: StoreEntry, id: string, opts?: { explicitScope?: boolean }): RemoteTargetHandle

  /**
   * Build the ordered list of remote store handles eligible for a mutation walk
   * (applying remote-only, explicit-scope, readonly, and withheld-server rules).
   */
  /** @internal */
  _remoteWalkCandidates(
    id: string,
    opts?: {
      targetScope?: string
      explicitEntry?: StoreEntry
      includeReadonly?: boolean
      entries?: readonly StoreEntry[]
    },
  ): RemoteTargetHandle[]
}

export const targetDispatchMethods: TargetDispatchMethods & ThisType<Plur> = {
  _validateExplicitScope(scope: string | undefined, caller: string): string | undefined {
    if (scope !== undefined && (typeof scope !== 'string' || scope.trim() === '')) {
      throw new TypeError(`${caller}: scope must be a non-empty string`)
    }
    if (scope) this.reloadConfigIfChanged()
    return scope
  },

  _resolveScopedRemoteTarget(
    scope: string | undefined,
    opts: { outcome: string; action: string; localAction: string; pinOnly?: boolean },
  ): StoreEntry | undefined {
    if (!scope || scope === 'primary') return undefined
    if (opts.pinOnly) {
      const entry = this._pinTargetEntry(scope, opts.outcome)
      if (!entry) {
        throw new Error(`Cannot pin in scope "${scope}": no writable url store is registered for it. Use scope "primary" for the local engram.`)
      }
      return entry
    }
    const entry = this._scopedUrlEntry(scope, opts.outcome)
    if (entry) return entry
    assertScopeNamesATarget(scope, this.config.stores ?? [], opts.action, opts.localAction)
    return undefined
  },

  _assertScopeAllowsRemoteWalk(id: string, targetScope: string | undefined): void {
    if (targetScope && (isLocalOnlyScope(targetScope, this.config.stores ?? [])
      || resolveScopeTarget(targetScope, this.config.stores ?? []).kind === 'local')) {
      throw new Error(
        `Engram not found in the local store: ${id} (scope: "${targetScope}"). `
        + `That scope names a local target, so no remote store was searched. `
        + `Omit scope to search everywhere, or pass the remote scope to target it directly.`,
      )
    }
  },

  async _probePrimaryCollisionBeforeLock(
    id: string,
    opts: {
      targetScope?: string
      skipLive?: boolean
      onlyIf?: (row: Engram) => boolean
      decide: (probes: CollisionProbe[]) => void
    },
  ): Promise<boolean> {
    if (opts.targetScope || !this._hasUrlStore()) return false
    const pre = (await this._loadTargeted([id])).find(e => e.id === id)
    if (!pre || (opts.onlyIf && !opts.onlyIf(pre))) return false
    opts.decide(await this._probeIdCollisions(id, opts.skipLive ? { skipLive: true } : undefined))
    return true
  },

  _decidePinProbes(id: string, pinned: boolean, probes: CollisionProbe[]): void {
    const verb = pinned ? 'pin' : 'unpin'
    const past = pinned ? 'pinned' : 'unpinned'
    const gerund = pinned ? 'pinning' : 'unpinning'
    for (const p of probes) {
      if (p.outcome === 'present') {
        throw new Error(
          `Ambiguous engram ID "${id}": exists in both the local store and remote scope "${p.scope}", so it was `
          + `not ${past}. Pass scope: "primary" for the local engram, or the namespaced id `
          + `${namespaceEngramId(this._stripRemotePrefix(id, p.scope), p.scope)} (or scope: "${p.scope}") for the remote one.`,
        )
      }
      if (p.outcome === 'auth_rejected') {
        const evidence = this._idSeenRemotely(id)
        if (evidence) throw this._rejectedTokenRefusal(p, id, evidence, verb, 'pass scope: "primary"')
        logger.warning(`[plur] ${this._rejectedTokenWarning(p, id, past)}`)
      }
      if (p.outcome === 'unreachable') {
        logger.warning(`[plur] remote scope "${p.scope}" could not be reached to rule out another engram with id ${id} `
          + `(${p.detail ?? 'no answer'}) — ${gerund} the LOCAL engram unverified.`)
      }
    }
  },

  async _mutatePrimaryRow<T>(
    id: string,
    mutate: (ctx: { engrams: Engram[]; engram: Engram; index: number }) => Promise<PrimaryRowMutation<T> | null> | PrimaryRowMutation<T> | null,
    opts?: { loadAll?: boolean },
  ): Promise<T | null> {
    return await this._withStoreLock(this.paths.engrams, async () => {
      const engrams = opts?.loadAll ? await this._primaryStore.load() : await this._loadTargeted([id])
      const index = engrams.findIndex(e => e.id === id)
      if (index === -1) return null
      const plan = await mutate({ engrams, engram: engrams[index], index })
      if (!plan) return null
      if (plan.write) {
        if (plan.replacement) engrams[index] = plan.replacement
        if (opts?.loadAll) await this._writeEngrams(this.paths.engrams, engrams)
        else await this._updateEngrams(engrams, [engrams[index]])
        await this._syncIndex()
      }
      if (plan.afterWrite) await plan.afterWrite()
      return plan.result
    })
  },

  async _mutateSecondaryRow(
    id: string,
    opts: {
      readonlyError: string
      mutate: (ctx: { engram: Engram; storeInfo: SecondaryStoreMatch; storeEngrams: Engram[] }) => Promise<'mutated' | 'noop'> | 'mutated' | 'noop'
      afterWrite?: (engram: Engram, storeInfo: SecondaryStoreMatch) => void | Promise<void>
    },
  ): Promise<boolean> {
    const storeInfo = await this._findEngramStore(id)
    if (!storeInfo || storeInfo.path === this.paths.engrams) return false
    if (storeInfo.readonly) throw new Error(opts.readonlyError)
    return await this._withStoreLock(storeInfo.path, async () => {
      const storeEngrams = await this._storeAt(storeInfo.path).load()
      const engram = storeEngrams.find(e => e.id === storeInfo.originalId)
      if (!engram) return false
      const action = await opts.mutate({ engram, storeInfo, storeEngrams })
      if (action === 'mutated') {
        await this._writeEngrams(storeInfo.path, storeEngrams)
        await this._syncIndex()
        if (opts.afterWrite) await opts.afterWrite(engram, storeInfo)
      }
      return true
    })
  },

  _hasSameHostReadonlyStore(entry: StoreEntry): boolean {
    if (!entry.url) return false
    const endpoint = normalizeEndpointUrl(entry.url)
    return (this.config.stores ?? []).some(
      s => s.readonly === true && !!s.url && normalizeEndpointUrl(s.url) === endpoint,
    )
  },

  _openRemoteTarget(entry: StoreEntry, id: string, opts?: { explicitScope?: boolean }): RemoteTargetHandle {
    const serverId = opts?.explicitScope
      ? this._stripForScope(id, entry.scope)
      : this._stripRemotePrefix(id, entry.scope)
    const isNamespaced = serverId !== id
    const driver = this._getRemoteDriver({ url: entry.url!, token: entry.token, scope: entry.scope })
    let rowFetched = false
    let cachedRow: Engram | null = null
    let probeFetched = false
    let cachedProbe: 'owned' | 'absent' | 'unknown' | null = null

    const getRow = async (): Promise<Engram | null> => {
      if (!rowFetched) {
        rowFetched = true
        if (typeof driver.getById === 'function') {
          try {
            cachedRow = await driver.getById(serverId)
          } catch {
            cachedRow = null
          }
        }
      }
      return cachedRow
    }

    const probeOwnership = async (): Promise<'owned' | 'absent' | 'unknown'> => {
      if (!probeFetched) {
        probeFetched = true
        if (typeof driver.probeById === 'function') {
          try {
            cachedProbe = await driver.probeById(serverId, { signal: AbortSignal.timeout(REMOTE_PROBE_TIMEOUT_MS) })
          } catch {
            cachedProbe = 'unknown'
          }
        } else {
          cachedProbe = (await getRow()) ? 'owned' : 'absent'
        }
      }
      return cachedProbe!
    }

    const isTeamOwned = async (): Promise<boolean> => {
      if (typeof driver.probeById === 'function') {
        const ownership = await probeOwnership()
        if (ownership === 'unknown' || ownership === 'absent') return false
      }
      const row = await getRow()
      return !!row && this._isDeliverableTeamScope(row.scope)
    }

    const checkRowAccess = async (verb: string, accessOpts?: { eagerRow?: boolean }): Promise<'ok' | 'other-store' | 'unverified'> => {
      const sameHostReadonly = this._hasSameHostReadonlyStore(entry)
      if (!accessOpts?.eagerRow && !sameHostReadonly && !rowFetched) return 'ok'
      const row = await getRow()
      if (row && !this._rowInStore(row, entry)) return 'other-store'
      if (sameHostReadonly) {
        if (!row) return 'unverified'
        await this._mayChangeRemoteRow(entry, driver, id, verb, row)
      }
      return 'ok'
    }

    return {
      entry,
      driver,
      serverId,
      isNamespaced,
      getRow,
      hasFetchedRow: () => rowFetched,
      probeOwnership,
      isTeamOwned,
      checkRowAccess,
    }
  },

  _remoteWalkCandidates(
    id: string,
    opts?: {
      targetScope?: string
      explicitEntry?: StoreEntry
      includeReadonly?: boolean
      entries?: readonly StoreEntry[]
    },
  ): RemoteTargetHandle[] {
    const out: RemoteTargetHandle[] = []
    const entries = opts?.explicitEntry ? [opts.explicitEntry] : (opts?.entries ?? this.config.stores ?? [])
    for (const entry of entries) {
      if (!entry.url) continue
      if (!opts?.includeReadonly && entry.readonly === true) continue
      if (this._remoteOnly) {
        const allowed = opts?.explicitEntry
          ? this._isDeliverableTeamScope(entry.scope)
          : this._remoteOnlyWalkAllows(entry.scope, opts?.targetScope)
        if (!allowed) continue
      }
      if (!opts?.explicitEntry && opts?.targetScope && entry.scope !== opts.targetScope) continue
      const handle = this._openRemoteTarget(entry, id, { explicitScope: !!opts?.explicitEntry })
      if (!opts?.explicitEntry && !opts?.targetScope && !handle.isNamespaced && this._withholdsServer(entry.url)) continue
      out.push(handle)
    }
    return out
  },
}
