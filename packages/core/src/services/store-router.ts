import type { HostRecallOutcome } from '../remote-recall.js'
import type { StoreEntry } from '../schemas/config.js'
import { isScopeWithin } from '../scope-util.js'
import { resolveScopeTarget, ScopeConflictError, urlGroupsForScope } from '../store-resolver.js'
import { normalizeEndpointUrl, RemoteCapabilityCache, RemoteStore } from '../store/remote-store.js'

/**
 * Per-engine remote driver pool, capability cache, `/me` identity map, and scope routing queries.
 */
export class StoreRouterService {
  /**
   * Per-engine pool of RemoteStore drivers, keyed by url+scope+token, each with its
   * own TTL cache. Cache peeks are synchronous and never fire a network load until
   * `warmRemoteCaches()` warms the driver.
   */
  readonly remoteStores = new Map<string, RemoteStore>()

  /** Runtime-scoped capability cache shared by every RemoteStore this engine opens. */
  readonly capabilityCache = new RemoteCapabilityCache()

  /**
   * The `/me` identity each remote token last reported, keyed `normalizedUrl::token`.
   * Filled by every successful `/me`; dropped when a later `/me` fails, so
   * "unknown" — never fetched, offline, token rejected — is the fail-closed state.
   */
  readonly meIdentities = new Map<string, { username: string; org_id: string }>()

  /** Last per-host recall outcomes (in-process), keyed by normalized URL. */
  readonly lastRemoteOutcomes = new Map<string, { outcome: HostRecallOutcome; observed_at: number }>()

  tokenEnvFor(url: string, stores: readonly StoreEntry[], scope?: string): string | undefined {
    const key = normalizeEndpointUrl(url)
    const matching = stores.filter(s => s.url && normalizeEndpointUrl(s.url) === key && s.token_env)
    return (matching.find(s => s.scope === scope) ?? matching[0])?.token_env
  }

  getRemoteDriver(entry: { url: string; token?: string; scope: string }, stores: readonly StoreEntry[]): RemoteStore {
    const baseKey = `${entry.url}::${entry.scope}`
    const key = `${baseKey}::${entry.token ?? ''}`
    let driver = this.remoteStores.get(key)
    if (!driver) {
      for (const k of this.remoteStores.keys()) {
        if (k !== key && k.startsWith(baseKey + '::')) this.remoteStores.delete(k)
      }
      // A `token_env` store whose variable is unset gets a driver that refuses every request, naming the variable.
      const tokenEnv = entry.token ? undefined : this.tokenEnvFor(entry.url, stores, entry.scope)
      const endpoint = normalizeEndpointUrl(entry.url)
      driver = new RemoteStore(entry.url, entry.token ?? '', entry.scope, {
        ...(tokenEnv ? { tokenEnv } : {}),
        capabilityCache: this.capabilityCache,
        acceptsScope: scope => isScopeWithin(scope, entry.scope) || stores.some(s =>
          !!s.url && (s.token ?? '') === (entry.token ?? '') && normalizeEndpointUrl(s.url) === endpoint && isScopeWithin(scope, s.scope)),
      })
      this.remoteStores.set(key, driver)
    }
    return driver
  }

  /** Create a non-pooled driver (for verification / doctor probes) backed by this engine's capability cache. */
  createTransientDriver(url: string, token: string, scope: string, opts?: { tokenEnv?: string }): RemoteStore {
    return new RemoteStore(url, token, scope, {
      ...(opts?.tokenEnv ? { tokenEnv: opts.tokenEnv } : {}),
      capabilityCache: this.capabilityCache,
    })
  }

  resolveRemoteStoreForScope(
    scope: string,
    stores: readonly StoreEntry[],
    getDriver?: (entry: { url: string; token?: string; scope: string }) => RemoteStore,
  ): RemoteStore | null {
    // A scope two servers claim is refused, never sent to whichever is listed first.
    const target = resolveScopeTarget(scope, stores)
    if (target.kind === 'conflict') throw new ScopeConflictError(scope, target.servers)
    if (target.kind !== 'remote' || !target.writable) return null
    const { entry } = target
    const driverEntry = { url: entry.url!, token: entry.token, scope: entry.scope }
    return getDriver ? getDriver(driverEntry) : this.getRemoteDriver(driverEntry, stores)
  }

  refuseScopeConflict(scope: string, stores: readonly StoreEntry[]): void {
    const target = resolveScopeTarget(scope, stores)
    if (target.kind === 'conflict') throw new ScopeConflictError(scope, target.servers)
  }

  isRemoteBackedScope(scope: string, stores: readonly StoreEntry[]): boolean {
    return resolveScopeTarget(scope, stores).kind !== 'local'
  }

  hasUrlStoreForScope(scope: string, stores: readonly StoreEntry[]): boolean {
    return urlGroupsForScope(scope, stores).length > 0
  }

  isRemoteWriteScope(scope: string, stores: readonly StoreEntry[]): boolean {
    return this.remoteWriteEntry(scope, stores) !== undefined
  }

  remoteWriteEntry(scope: string, stores: readonly StoreEntry[]): StoreEntry | undefined {
    const target = resolveScopeTarget(scope, stores)
    return target.kind === 'remote' && target.writable ? target.entry : undefined
  }

  scopedUrlEntry(scope: string, outcome: string, stores: readonly StoreEntry[]): StoreEntry | undefined {
    const target = resolveScopeTarget(scope, stores)
    if (target.kind === 'conflict') throw new ScopeConflictError(scope, target.servers, outcome)
    // Under a company server's org but not granted: the remote walk must not act on a row of another store instead.
    if (target.kind === 'unauthorized') {
      throw new Error(`"${scope}" is not granted to you on ${target.server}; ${outcome}. `
        + 'Ask an admin for access, or pass a granted scope (plur stores list).')
    }
    return target.kind === 'remote' ? target.entry : undefined
  }

  pinCandidateStores(stores: readonly StoreEntry[]): StoreEntry[] {
    return stores.filter(s => !s.url || s.readonly !== true)
  }

  pinTargetEntry(scope: string, outcome: string, stores: readonly StoreEntry[]): StoreEntry | undefined {
    const target = resolveScopeTarget(scope, this.pinCandidateStores(stores))
    if (target.kind === 'conflict') throw new ScopeConflictError(scope, target.servers, outcome)
    return target.kind === 'remote' ? target.entry : undefined
  }

  meKey(url: string, token: string | undefined): string {
    return `${normalizeEndpointUrl(url)}::${token ?? ''}`
  }

  noteMeIdentity(url: string, token: string | undefined, me: { username?: string; org_id?: string } | null): void {
    const key = this.meKey(url, token)
    if (me && typeof me.username === 'string' && me.username.length > 0) {
      this.meIdentities.set(key, { username: me.username, org_id: typeof me.org_id === 'string' ? me.org_id : '' })
    } else {
      this.meIdentities.delete(key)
    }
  }

  isOwnRemoteNamespace(scope: string, stores: readonly StoreEntry[]): boolean {
    const target = resolveScopeTarget(scope, stores)
    const entry = target.kind === 'remote' ? target.entry : undefined
    if (!entry?.url) return false
    const id = this.meIdentities.get(this.meKey(entry.url, entry.token))
    if (!id) return false
    const s = scope.toLowerCase()
    const user = id.username.toLowerCase()
    const own = [`user:${user}`, ...(id.org_id ? [`user:${id.org_id.toLowerCase()}:${user}`] : [])]
    return own.some(o => isScopeWithin(s, o))
  }

  refuseRemotePersonalAutoRoute(scope: string, stores: readonly StoreEntry[]): boolean {
    return this.isRemoteBackedScope(scope, stores) && !this.isOwnRemoteNamespace(scope, stores)
  }
}
