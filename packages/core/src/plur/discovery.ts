import { configFileStamp, readConfig, readConfigDocument, updateConfigFile } from '../config.js'
import { DISCOVERY_FUTURE_SKEW_MS, DISCOVERY_MAX_AGE_MS } from '../git-origin.js'
import { Plur } from '../index.js'
import { decodeJwtExpiry, decodeJwtPayload } from '../jwt.js'
import { logger } from '../logger.js'
import { SENSITIVITY_CATEGORIES, type SensitivityCategory } from '../schemas/scope-metadata.js'
import { checkOwnerOnly } from '../owner-only.js'
import { redactToken } from '../redact-token.js'
import type { StoreEntry } from '../schemas/config.js'
import { ServerStoreEntrySchema } from '../schemas/config.js'
import { isSharedScope } from '../scope-util.js'
import { acceptDiscoveredScopes } from '../server-discovery.js'
import { isSafeScopeName, safeOrigin, withCompatScope } from '../store-expand.js'
import type { MeResponse } from '../store/remote-store.js'
import { classifyRemoteFailure, isAuthFailure } from '../remote-failure.js'
import { normalizeEndpointUrl, RemoteHttpError, RemoteStore, tokenEnvUnsetMessage } from '../store/remote-store.js'
import { checkOwnerTerminal } from '../owner-gate.js'
import { acceptedClaims, heldClaims, mountWaiting, splitGranted, withAccepted, type HeldServerClaims } from '../server-claims.js'
import { RemoteConfigurationError, RemoteRequestError } from '../store/authenticated-fetch.js'
import { checkStoreWrite, StoreWriteConflictError, type StoreWriteAuthority } from '../store-additions.js'
import { type PinActor, PinDeniedError } from '../pin-policy.js'
import { DISCOVERY_SNAPSHOT_KEYS, discoveryChanged, isEnterpriseServerEntry, isPlainObject, outboxEntryKeys, sanitizeForbidCategories, scopesServedElsewhere, serverCredential, stableJson, stringList } from './helpers.js'
import { type CheckResult, type RegisterDiscoveredResult, type RemoteHealth, type RemoteScopeDiscovery, type ServerDiscoveryOutcome, type ServerStoreCheck, type StoreSummary } from './types.js'

export interface DiscoveryMethods {
  /** Build the primary-store summary row. Shared by listStores +
   * listStoresAsync to keep them in lockstep. */
  /** @internal */
  _primaryStoreRow(): Promise<StoreSummary>

  /**
   * @deprecated Use {@link listStoresAsync} for accurate remote engram counts.
   * The sync variant reads only the remote drivers' in-memory peek cache,
   * which does not self-populate: a remote store's engram_count stays 0 on
   * EVERY call until something explicitly warms the cache
   * (`warmRemoteCaches()`, e.g. via session_start). Retained for callers
   * that cannot await.
   */
  listStores(): Promise<Array<StoreSummary>>

  /**
   * List all configured stores with accurate remote engram counts. Awaits
   * remote driver loads with a 5s per-store timeout so a single slow or
   * unreachable remote can never hang the entire call.
   *
   * Use for `plur_stores_list` and CLI diagnostics where freshness matters
   * more than latency.
   */
  listStoresAsync(): Promise<Array<StoreSummary>>

  /**
   * Pre-load all remote store caches so subsequent sync reads see data.
   * Call once before injection to avoid the cold-start race.
   *
   * Each remote load races against a 5-second timeout — a single hung or
   * slow remote must not block session_start indefinitely. Same pattern as
   * listStoresAsync. clearTimeout on the success path prevents
   * accumulating dangling timers in the long-lived MCP server process.
   */
  warmRemoteCaches(): Promise<void>

  /** Return writable remote store scopes for AI caller guidance. */
  getWritableRemoteScopes(): Array<{ scope: string; url: string }>

  /**
   * One entry per distinct remote URL (keyed by {@link normalizeEndpointUrl},
   * first configured spelling reported) with its first token. First-token-wins
   * is safe only for identity probes (`/me`, health); recall dialing groups by
   * (url, token) via `_remoteRecallHosts`.
   */
  _distinctRemoteEndpoints(): Array<{ url: string; token?: string }>

  /** All store entries registered against `url` under ANY spelling of that
   *  endpoint — the identity-normalized counterpart of
   *  `stores.filter(s => s.url === url)`. Public for the remote-recall leg's
   *  callers and tests. */
  _storesForEndpoint(url: string): StoreEntry[]

  /**
   * Distinct (url, token) groups among the configured remote stores —
   * the AUTH-identity counterpart of {@link _distinctRemoteEndpoints}. Same
   * `::` composite key as `_remoteRecallHosts`: two entries on one URL
   * with DIFFERENT tokens are two distinct credentials with independent
   * validity, so token-status surfaces must report them separately rather
   * than letting first-token-wins mask a dead second token. URL identity is
   * normalized ({@link normalizeEndpointUrl}); the first-configured spelling
   * is reported. `scopes` lists the group's registered scopes in config order.
   */
  remoteEndpointTokenGroups(): Array<{ url: string; token?: string; scopes: string[]; tokenEnv?: string }>

  /**
   * Discover which scopes each remote token is authorized for (`GET /api/v1/me`)
   * and which are not yet registered locally. Read-only; each call is
   * timeout-raced and failures are per URL, so one bad endpoint never sinks the
   * rest. `opts.url` restricts it to one URL.
   */
  discoverRemoteScopes(opts?: { url?: string; timeoutMs?: number }): Promise<RemoteScopeDiscovery[]>

  /**
   * One `GET /api/v1/me` on this url's cached driver, raced against a timeout.
   * Shared by {@link discoverRemoteScopes}, {@link checkRemoteHealth} and
   * {@link refreshServerScopes}. Throws the driver's error (a
   * {@link RemoteHttpError} for a non-2xx answer) or a timeout error.
   */
  /** @internal */
  _probeMe(url: string, token: string | undefined, timeoutMs: number, scope?: string): Promise<MeResponse>

  /**
   * Refresh server entries (`scopes` + `enterprise`) from `GET /api/v1/me` into config.yaml,
   * in parallel. {@link acceptDiscoveredScopes} decides: a failed or degraded answer never
   * replaces a non-empty cache. Never writes `pinned_scopes`, and of `enterprise` only `accepted` (server-claims.ts); `scope_settings`
   * only via {@link persistScopeMetadata}. Timestamp-only changes are written at most daily;
   * raw read-modify-write under the config lock, keeping unknown keys.
   */
  /** Endpoints {@link refreshServerScopes} probes (file only, no network), so each is refreshed or probed, never neither. */
  _serverDiscoveryEndpoints(): Map<string, { url: string; status?: string; checked_at?: string }>

  refreshServerScopes(opts?: { url?: string; timeoutMs?: number; onConfigWrite?: (before: string | null, after: string) => void }): Promise<ServerDiscoveryOutcome[]>

  /** What team servers claim beyond what the owner accepted at sign-in (server-claims.ts). Reads config.yaml only.
   *  `scopes` is filled only where unscoped saves may be routed to a shared scope at all. */
  heldServerClaims(): HeldServerClaims[]

  /** Accept exactly the claims the owner was shown. The caller runs the owner check (owner-gate.ts). */
  acceptServerClaims(shown: readonly HeldServerClaims[]): void

  /** The raw `stores` array of config.yaml as on disk ([] when absent or unreadable). */
  /** @internal */
  _readRawStores(strict?: boolean): unknown[]

  /**
   * Read-modify-write of the raw `stores` array under the config lock, written
   * atomically only when `mutate` reports a change; every other top-level key
   * and every untouched entry is kept. Same discipline as
   * {@link persistDismissedScopes}: a read error other than ENOENT aborts.
   */
  /** @internal */
  _updateRawStores(mutate: (rawStores: unknown[]) => boolean, authority: StoreWriteAuthority, onConfigWrite?: (before: string | null, after: string) => void): void

  /** Observational diagnostics: never refresh grants, change permissions or flush saves. */
  checkServerStores(opts?: { timeoutMs?: number }): Promise<ServerStoreCheck[]>

  /** @internal */
  _enterpriseRecoveryEndpoint(url: string): boolean

  /**
   * Local-only read of each configured remote token's JWT expiry. No
   * network. Returns one entry per distinct remote URL; `expiresInDays`/`expired`
   * are null/false for opaque (non-JWT) keys. Used by session_start to warn
   * about imminent/past expiry without a round-trip.
   */
  remoteTokenExpiries(now?: number): Array<{ url: string; scopes: string[]; enterprise?: boolean; expiresAt: string | null; expiresInDays: number | null; expired: boolean }>

  /**
   * Probe each remote credential via `GET /api/v1/me` (timeout-raced) plus a
   * local JWT-expiry read: 'auth_expired' (reauth) vs 'unreachable'. Read-only;
   * per (url, token) group ({@link remoteEndpointTokenGroups}), since each token
   * expires independently. Powers `plur_doctor` and `plur login --status`. JWT
   * claims are display-only and unverified; `/me` fields are server-confirmed.
   */
  checkRemoteHealth(opts?: { timeoutMs?: number }): Promise<RemoteHealth[]>

  /**
   * Register every authorized-but-unregistered scope discovered for the
   * configured remote URL(s). One token → all the user's team scopes in
   * a single action. Relies on URL+scope dedup so multiple scopes coexist
   * under one URL. Scopes the user has dismissed are respected — the
   * batch path skips them; only the per-scope {@link registerScope}
   * overrides a dismissal.
   *
   * Returns per-URL what was newly `added` vs `already_registered`. A URL whose
   * `/me` failed yields `ok:false` and registers nothing.
   *
   * Each new scope is a new store, so it follows {@link addStore}'s policy
   * for `actor` (else this instance's default actor): under
   * `pinning.agents` request/deny a restricted caller is refused with
   * PinDeniedError before anything new is written.
   */
  registerDiscoveredScopes(opts?: { url?: string; timeoutMs?: number; actor?: PinActor }): Promise<RegisterDiscoveredResult[]>

  /**
   * Single source of truth for the "authorized but unregistered" offer (CLI
   * `plur scopes` and the session-start hint): shared-family scopes the token
   * may use that are neither registered nor dismissed, deduped, with
   * descriptions. Personal scopes are excluded (not registrable). `failures`
   * lets callers tell "nothing to offer" from "could not reach the server".
   */
  offerableScopes(opts?: { url?: string; timeoutMs?: number }): Promise<{
    scopes: Array<{ scope: string; url: string; description?: string }>
    failures: Array<{ url: string; error?: string }>
  }>

  /**
   * Register a SINGLE authorized-but-unregistered shared scope — the
   * per-scope counterpart to {@link registerDiscoveredScopes} (all-or-nothing).
   * Discovers which configured remote authorizes `scope`, then adds one store
   * entry via the same url+scope-idempotent {@link addStore} path.
   *
   * Rejects personal-family scopes (`user:*`/`global`/…) — same guard as
   * the batch path: a `/me`-advertised personal scope must never become a
   * routing target for the user's default/unscoped writes. Throws if no
   * configured remote authorizes the scope. A new scope follows
   * {@link addStore}'s store-registration policy for `actor`.
   */
  registerScope(scope: string, opts?: { url?: string; timeoutMs?: number; actor?: PinActor }): Promise<{ url: string; status: 'added' | 'already_registered' | 'updated' | 'overwritten' | 'token_rotated' }>

  /**
   * Dismiss a scope from the "authorized but unregistered" offer. It is
   * remembered in config (`dismissed_scopes`) and excluded from
   * discoverRemoteScopes().unregistered + the session-start hint until
   * {@link reofferScopes}. No-op if already dismissed.
   */
  dismissScope(scope: string): void

  /** Lowercased `dismissed_scopes` for case-insensitive membership tests.
   *  The stored values keep their original case. */
  /** @internal */
  _dismissedScopeKeys(): Set<string>

  /** Clear all dismissals — dismissed scopes are offered again. */
  reofferScopes(): void

  /** The scopes currently dismissed from the offer. */
  getDismissedScopes(): string[]

  /**
   * Persist `dismissed_scopes` to config.yaml, preserving every other top-level
   * key, then refresh the in-memory config + mtime. Mirrors {@link persistStores}:
   * a config that exists but cannot be read aborts rather than truncating,
   * and the read-modify-write runs under the config lock
   * ({@link updateConfigFile}) so a concurrent config persist path can't be
   * last-writer-wins'd away. Dedup is case-insensitive (first spelling wins)
   * so case variants of one scope never accumulate.
   */
  /** @internal */
  persistDismissedScopes(list: string[]): void

  /** @internal The dismissed list, changed from what is on disk now; `null` from `next` writes nothing. */
  _updateDismissedScopes(next: (current: string[]) => string[] | null): void

  /**
   * Sync server scope metadata (covers/description/sensitivity) from /me into
   * matching local store entries, so suggestScope() works for remote scopes.
   * Skips personal-family scopes; writes nothing when the persisted result is unchanged.
   * TRUST RULE: remote sensitivity may only TIGHTEN the leak guard. A remote
   * `allow` is never persisted (it would let a hostile endpoint disarm the guard);
   * only `forbid` is, sanitized to SENSITIVITY_CATEGORIES and only ADDED to the local effective forbid (union), never replacing it. A hand-edited local
   * `allow` is kept. Changed `forbid` scopes are passed to persistStores
   * (`serverSensitivityScopes`) so the writeback merge does not discard them.
   */
  persistScopeMetadata(discoveries: RemoteScopeDiscovery[], onConfigWrite?: (before: string | null, after: string) => void): void

  /** Registered shared scopes whose server sends `covers` and whose entry here has none: an unscoped save cannot be matched to them (#1173). */
  scopesMissingCovers(discoveries: RemoteScopeDiscovery[]): string[]

  /**
   * Set the session default scope used by learn/learnRouted when none is given.
   * Without `session` it sets the process-wide slot (CLI, one-session MCP).
   * A `Plur` serving concurrent sessions MUST pass `session` and thread the same
   * key through `LearnContext.session`, or one session decides where another's
   * write lands. `null` for a keyed session means "no scope" (auto-route), unlike
   * an unregistered key, which inherits the process slot.
   */
  setSessionScope(scope: string | null, opts?: { session?: string }): void

  /**
   * Adjust the session default scope MID-session: `setSessionScope` plus a
   * `session_scope_changed` history event, so the active scope can be
   * reconstructed later. `setSessionScope` stays the silent primitive for
   * bootstrap. Same keying rules (ADR-0004). Returns previous and new scope.
   */
  adjustSessionScope(scope: string | null, opts?: { session?: string; reason?: string; trigger?: 'set' | 'clear' }): { previous: string | null; next: string | null }

  /**
   * Get the session-level default scope for `opts.session`, or the process-wide
   * one when no session is named. Returns null if not set.
   */
  getSessionScope(opts?: { session?: string }): string | null

  /**
   * Forget a session's scope registration. Call on session end: a long-lived
   * deployment would otherwise retain one entry per session it has ever served.
   * Omitting `session` clears the process-wide slot.
   */
  clearSessionScope(opts?: { session?: string }): void

  /** Session keys with their own scope registration. Diagnostic / test seam. */
  trackedSessionScopes(): string[]
}

export const discoveryMethods: DiscoveryMethods & ThisType<Plur> = {
  async _primaryStoreRow(): Promise<StoreSummary> {
    return {
      path: this.paths.engrams,
      scope: 'global',
      shared: false,
      readonly: false,
      engram_count: (await this._loadCached(this.paths.engrams)).filter(e => e.status !== 'retired').length,
    }
  },

  async listStores(): Promise<Array<StoreSummary>> {
    this.reloadConfigIfChanged()  // pick up out-of-process config edits
    const stores = this.config.stores ?? []
    const additional = stores.map(async s => {
      let count = 0
      if (s.url) {
        try { count = this._loadRemoteCached(s).filter(e => e.status !== 'retired').length } catch {}
      } else if (s.path) {
        try { count = (await this._loadCached(s.path)).filter(e => e.status !== 'retired').length } catch {}
      }
      return {
        path:     s.path,
        url:      s.url,
        scope:    s.scope,
        shared:   s.shared,
        readonly: s.readonly,
        engram_count: count,
        // Surface self-describing metadata in discovery when present.
        ...(s.description !== undefined ? { description: s.description } : {}),
        ...(s.covers !== undefined ? { covers: s.covers } : {}),
      }
    })
    return [await this._primaryStoreRow(), ...(await Promise.all(additional))]
  },

  async listStoresAsync(): Promise<Array<StoreSummary>> {
    this.reloadConfigIfChanged()  // pick up out-of-process config edits
    const stores = this.config.stores ?? []
    const REMOTE_LOAD_TIMEOUT_MS = 5000

    // remote-only: only the folder's own team store is loaded; the others are
    // listed from config.yaml alone, with no count.
    const ro = this._activeBinding()
    const additional = await Promise.all(stores.map(async s => {
      let count = 0
      if (s.url && (this._withholdsServer(s.url) || (ro && !(s.scope === ro.scope && !ro.blocked && this._isDeliverableTeamScope(s.scope))))) {
        // not contacted
      } else if (s.url) {
        try {
          const driver = this._getRemoteDriver({ url: s.url, token: s.token, scope: s.scope })
          // Race driver.load() against a timeout — a hung remote must not
          // hang the listing call. On timeout, count stays 0. The clearTimeout
          // in finally is critical: in a long-lived MCP server, uncleaned
          // timers per remote × per call would keep the event loop active.
          let timeoutHandle: ReturnType<typeof setTimeout> | undefined
          const loadWithTimeout = Promise.race([
            driver.load().finally(() => { if (timeoutHandle) clearTimeout(timeoutHandle) }),
            new Promise<never>((_, reject) => {
              timeoutHandle = setTimeout(
                () => reject(new Error(`remote load timeout (${REMOTE_LOAD_TIMEOUT_MS}ms)`)),
                REMOTE_LOAD_TIMEOUT_MS,
              )
            }),
          ])
          const engrams = await loadWithTimeout
          count = engrams.filter(e => e.status !== 'retired').length
        } catch { /* network/auth failure or timeout — report 0, don't crash */ }
      } else if (s.path) {
        try { count = (await this._loadCached(s.path)).filter(e => e.status !== 'retired').length } catch {}
      }
      return {
        path:     s.path,
        url:      s.url,
        scope:    s.scope,
        shared:   s.shared,
        readonly: s.readonly,
        engram_count: count,
        // Surface self-describing metadata in discovery when present.
        ...(s.description !== undefined ? { description: s.description } : {}),
        ...(s.covers !== undefined ? { covers: s.covers } : {}),
      }
    }))
    return [await this._primaryStoreRow(), ...(await Promise.all(additional))]
  },

  async warmRemoteCaches(): Promise<void> {
    const stores = this.config.stores ?? []
    // remote-only: only the folder's own team store.
    const ro = this._activeBinding()
    const remoteStores = stores.filter(s => s.url && !this._withholdsServer(s.url) && (!ro || (!ro.blocked && !!ro.scope && s.scope === ro.scope && this._isDeliverableTeamScope(s.scope))))
    const REMOTE_LOAD_TIMEOUT_MS = 5000
    await Promise.all(
      remoteStores.map(s => {
        const driver = this._getRemoteDriver({ url: s.url!, token: s.token, scope: s.scope })
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined
        return Promise.race([
          driver.load().finally(() => { if (timeoutHandle) clearTimeout(timeoutHandle) }),
          new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(
              () => reject(new Error(`remote warm timeout (${REMOTE_LOAD_TIMEOUT_MS}ms)`)),
              REMOTE_LOAD_TIMEOUT_MS,
            )
          }),
        ]).catch(() => { /* errors logged inside RemoteStore; timeout swallowed */ })
      }),
    )
  },

  getWritableRemoteScopes(): Array<{ scope: string; url: string }> {
    return (this.config.stores ?? [])
      .filter(s => s.url && !s.readonly)
      .map(s => ({ scope: s.scope, url: s.url! }))
  },

  _distinctRemoteEndpoints(): Array<{ url: string; token?: string }> {
    const byUrl = new Map<string, { url: string; token?: string }>()
    for (const s of this.config.stores ?? []) {
      if (!s.url) continue
      const key = normalizeEndpointUrl(s.url)
      if (!byUrl.has(key)) byUrl.set(key, { url: s.url, token: s.token })
    }
    return [...byUrl.values()]
  },

  _storesForEndpoint(url: string): StoreEntry[] {
    const key = normalizeEndpointUrl(url)
    return (this.config.stores ?? []).filter(s => s.url !== undefined && normalizeEndpointUrl(s.url) === key)
  },

  remoteEndpointTokenGroups(): Array<{ url: string; token?: string; scopes: string[]; tokenEnv?: string }> {
    const groups = new Map<string, { url: string; token?: string; scopes: string[]; tokenEnv?: string }>()
    for (const s of this.config.stores ?? []) {
      if (!s.url) continue
      const key = `${normalizeEndpointUrl(s.url)}::${s.token ?? ''}`
      let g = groups.get(key)
      if (!g) { g = { url: s.url, token: s.token, scopes: [] }; groups.set(key, g) }
      if (!s.token && s.token_env && !g.tokenEnv) g.tokenEnv = s.token_env
      if (!g.scopes.includes(s.scope)) g.scopes.push(s.scope)
    }
    return [...groups.values()]
  },

  async discoverRemoteScopes(opts?: { url?: string; timeoutMs?: number }): Promise<RemoteScopeDiscovery[]> {
    const timeoutMs = opts?.timeoutMs ?? 5000
    // Endpoint identity is normalized so a caller
    // restricting by one spelling still matches an entry configured under
    // another, and `registered` sees every spelling's entries.
    const endpoints = this._distinctRemoteEndpoints()
      .filter(e => !opts?.url || normalizeEndpointUrl(e.url) === normalizeEndpointUrl(opts.url))

    return Promise.all(endpoints.map(async ({ url, token }) => {
      const registered = this._storesForEndpoint(url).map(s => s.scope)
      try {
        const me = await this._probeMe(url, token, timeoutMs, registered[0] ?? '')
        this._noteMeIdentity(url, token, me)
        const registeredSet = new Set(registered)
        // Scopes the user has dismissed from the offer are not "actionable" —
        // drop them from `unregistered` so the session-start hint and CLI stop
        // re-surfacing them every session. `plur scopes --reoffer` clears these.
        // Membership is CASE-INSENSITIVE: the /me scope grammar admits
        // uppercase, so a case-variant re-advertisement of a dismissed scope
        // must not resurrect the offer. Stored values keep their original case.
        const dismissedSet = this._dismissedScopeKeys()
        // Accepted through `plur scopes accept`, not registered one by one.
        const waiting = new Set(heldClaims(this._readRawStores()).filter(h => normalizeEndpointUrl(h.url) === normalizeEndpointUrl(url)).flatMap(h => h.not_mounted ?? []))
        return {
          url,
          ok: true,
          username: me.username,
          org_id: me.org_id,
          role: me.role,
          authorized: me.scopes,
          registered,
          unregistered: me.scopes.filter(s => !registeredSet.has(s) && !dismissedSet.has(s.toLowerCase()) && !waiting.has(s)),
          // Server-authoritative metadata for the authorized scopes, already
          // validated in RemoteStore.me(). Empty for older servers.
          metadata: me.scope_metadata ?? [],
        }
      } catch (err) {
        this._noteMeIdentity(url, token, null)
        return {
          url, ok: false,
          authorized: [], registered, unregistered: [], metadata: [],
          error: err instanceof Error ? err.message : String(err),
        }
      }
    }))
  },

  async _probeMe(url: string, token: string | undefined, timeoutMs: number, scope = ''): Promise<MeResponse> {
    const driver = this._getRemoteDriver({ url, token, scope })
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    return Promise.race([
      driver.me().finally(() => { if (timeoutHandle) clearTimeout(timeoutHandle) }),
      new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error(`/me timeout (${timeoutMs}ms)`)), timeoutMs)
      }),
    ])
  },

  _serverDiscoveryEndpoints(): Map<string, { url: string; status?: string; checked_at?: string }> {
    const out = new Map<string, { url: string; status?: string; checked_at?: string }>()
    for (const r of this._readRawStores().filter(isEnterpriseServerEntry)) {
      const key = normalizeEndpointUrl(r.url)
      if (out.has(key)) continue
      const d = isPlainObject(r.discovery) ? r.discovery : {}
      out.set(key, {
        url: r.url,
        ...(typeof d.status === 'string' ? { status: d.status } : {}),
        ...(typeof d.checked_at === 'string' ? { checked_at: d.checked_at } : {}),
      })
    }
    return out
  },

  async refreshServerScopes(opts?: { url?: string; timeoutMs?: number; onConfigWrite?: (before: string | null, after: string) => void }): Promise<ServerDiscoveryOutcome[]> {
    const timeoutMs = opts?.timeoutMs ?? 5000
    this.reloadConfigIfChanged()
    // A registration on this instance is followed by its own refresh; one answer each.
    const signedIn = new Set(this._signedInServers)
    this._signedInServers.clear()
    const wanted = opts?.url ? normalizeEndpointUrl(opts.url) : undefined
    const servers = this._readRawStores()
      .filter(isEnterpriseServerEntry)
      .filter(r => !wanted || normalizeEndpointUrl(r.url) === wanted)
    if (!servers.length) return []

    // Network first, outside the lock; each answer is judged against the file
    // as it is when the write happens.
    type Answer = { url: string; revision: string; me: MeResponse | null; error?: { status?: number; message: string } }
    const answers = await Promise.all(servers.map(async (r): Promise<Answer> => {
      const url = r.url
      const { token, tokenEnv, revision } = serverCredential(r)
      if (!token) {
        const message = tokenEnv ? tokenEnvUnsetMessage(tokenEnv, safeOrigin(url)) : `no key is configured for ${safeOrigin(url)}`
        return { url, revision, me: null, error: { message } }
      }
      try {
        const me = await this._probeMe(url, token, timeoutMs, typeof r.scope === 'string' ? r.scope : '')
        this._noteMeIdentity(url, token, me)
        return { url, revision, me }
      } catch (err) {
        this._noteMeIdentity(url, token, null)
        // A server or proxy can echo the key back in its error body: every
        // encoding of it is removed before the message is kept.
        const message = redactToken(err instanceof Error ? err.message : String(err), token)
        return { url, revision, me: null, error: { status: err instanceof RemoteHttpError ? err.status : undefined, message } }
      }
    }))

    const outcomes: ServerDiscoveryOutcome[] = []
    const now = new Date().toISOString()
    this._updateRawStores(rawStores => {
      let changed = false
      for (const { url, revision, me, error } of answers) {
        const key = normalizeEndpointUrl(url)
        const matches = rawStores.flatMap((r, i) => (isEnterpriseServerEntry(r) && normalizeEndpointUrl(r.url) === key ? [i] : []))
        if (matches.length === 0) {
          // Removed by another process since the read above: nothing to write.
          outcomes.push({ url, status: 'failed', applied: false, scopes: [], rejected: [], pinned_unlisted: [], error: 'the server entry is no longer in config.yaml' })
          continue
        }
        if (matches.length > 1) {
          // Two server entries on one url (another key each): which one this
          // answer belongs to cannot be told here, so neither is written — the
          // same refusal as key rotation. Applying it to the first one would
          // put another key's scopes on it (formal RoutingDiscovery D4).
          outcomes.push({ url, status: 'failed', applied: false, scopes: [], rejected: [], pinned_unlisted: [],
            error: `more than one server entry in config.yaml has the url ${safeOrigin(url)}; nothing was changed. Keep one of them.` })
          continue
        }
        const idx = matches[0]
        const entry = rawStores[idx] as Record<string, unknown> & { url: string }
        if (serverCredential(entry).revision !== revision) {
          // The entry's key was replaced (or its token_env now resolves to
          // another key) while /me was in flight: this answer describes the
          // old key, so it is not written to the new one.
          outcomes.push({ url, status: 'failed', applied: false, scopes: stringList(entry.scopes), rejected: [], pinned_unlisted: [],
            error: `entry changed during refresh: the key for ${safeOrigin(url)} changed while its scopes were requested; nothing was changed. Run the refresh again.` })
          continue
        }
        const cached = stringList(entry.scopes)
        const oldDiscovery = isPlainObject(entry.discovery) ? entry.discovery : {}
        const cachedOrgId = typeof oldDiscovery.org_id === 'string' && oldDiscovery.org_id ? oldDiscovery.org_id : undefined
        // The key now answers as another account than the one discovered
        // before (a key swapped in, or a token_env that resolves to another
        // key). Under pinning.agents request/deny that account's scopes and
        // personal scope are not taken: an owner key change clears the
        // remembered account (owner review 2026-11-30).
        const cachedUsername = typeof oldDiscovery.username === 'string' && oldDiscovery.username ? oldDiscovery.username : undefined
        if (me && cachedUsername && me.username.toLowerCase() !== cachedUsername.toLowerCase() && this._pinDecisionFor('agent') !== 'allow') {
          logger.warning(`[plur:discovery] the key for ${safeOrigin(url)} now answers as another account than the one it was signed in with; its scopes were not changed. If that is intended, the owner signs in again with \`plur login\`.`)
          outcomes.push({ url, status: 'failed', applied: false, scopes: cached, rejected: [], pinned_unlisted: [],
            error: `the key for ${safeOrigin(url)} now answers as another account; nothing was changed. The owner signs in again with \`plur login\` to accept it.` })
          continue
        }
        const decision = acceptDiscoveredScopes({ me, error, cached, otherServersScopes: scopesServedElsewhere(rawStores, key), cachedOrgId })
        if (decision.orgChanged) {
          logger.warning(`[plur:discovery] ${safeOrigin(url)} now reports org "${me?.org_id}" but was discovered as org "${cachedOrgId}"; its scopes were not changed. If the org really changed, remove the server entry and sign in again.`)
        }
        // Taken at sign-in: the first answer, or a later one with the owner at a terminal.
        const had = acceptedClaims(entry)
        const take = signedIn.has(key) && decision.status === 'ok' && !!me
          && (had.at === undefined || checkOwnerTerminal({ what: 'Signing in' }).ok)
        // Under pinning.agents request or deny any other newly granted scope
        // waits for `plur scopes accept` (#1940).
        let waiting: string[] = []
        if (decision.replaceCache && !take && this._pinDecisionFor('agent') !== 'allow') {
          const split = splitGranted(entry, decision.scopes)
          decision.scopes = split.mounted
          waiting = split.waiting
        }
        let next: Record<string, unknown>
        if (decision.replaceCache && me) {
          const personal = decision.scopes.find(sc => sc.toLowerCase() === `user:${me.org_id}:${me.username}`.toLowerCase())
          // Unknown discovery keys (a newer client's) are kept; every known
          // snapshot key is replaced or, when this answer lacks it, removed.
          const unknownDiscovery = Object.fromEntries(Object.entries(oldDiscovery)
            .filter(([k]) => !(DISCOVERY_SNAPSHOT_KEYS as readonly string[]).includes(k)))
          // A changed compat scope takes the old one's top-level metadata
          // into scope_settings[old] first.
          next = {
            ...(personal ? withCompatScope(entry, personal) : entry),
            scopes: decision.scopes,
            discovery: {
              ...unknownDiscovery,
              discovered_at: now,
              ...(me.scopes_status !== 'absent' ? { scopes_status: me.scopes_status } : {}),
              ...(me.gitlab_host !== undefined ? { gitlab_host: me.gitlab_host } : {}),
              project_paths: me.project_paths,
              username: me.username,
              org_id: me.org_id,
              ...(me.key_expires_at !== undefined ? { key_expires_at: me.key_expires_at } : {}),
              status: decision.status,
              checked_at: now,
              ...(waiting.length ? { not_mounted: waiting } : {}),
            },
          }
        } else {
          next = { ...entry, discovery: { ...oldDiscovery, status: decision.status, checked_at: now } }
        }
        if (decision.replaceCache) {
          // The record comes from the entry as it was before this answer, with
          // the sign-in's own answer added.
          next = withAccepted(next, had, take ? { host: me!.gitlab_host, paths: me!.project_paths, scopes: decision.scopes, at: now } : undefined)
        }
        if (discoveryChanged(entry, next, decision.replaceCache ? 'discovered_at' : 'checked_at', Date.now())) {
          rawStores[idx] = next
          changed = true
        }

        const pinned = stringList(entry.pinned_scopes)
        const listed = new Set(me?.scopes ?? [])
        const pinned_unlisted = decision.status === 'ok' ? pinned.filter(p => !listed.has(p)) : []
        for (const p of pinned_unlisted) {
          const once = `${key}\0${p}`
          if (this._warnedPinnedUnlisted.has(once)) continue
          this._warnedPinnedUnlisted.add(once)
          logger.warning(`[plur:discovery] pinned scope "${p}" is not in the scope list ${safeOrigin(url)} sent; it stays registered because it is pinned`)
        }
        outcomes.push({
          url, status: decision.status, applied: decision.replaceCache, scopes: decision.scopes,
          rejected: decision.rejected, pinned_unlisted,
          ...(decision.replaceCache ? { accepted: acceptedClaims(next) } : {}),
          ...(me?.username ? { username: me.username } : {}),
          ...(error ? { error: error.message } : {}),
        })
      }
      return changed
      // A server's own refresh may add the scopes it grants to an entry
      // already listed (#1940), never a new store.
    }, { kind: 'server-refresh' }, opts?.onConfigWrite)

    // Server metadata lands in scope_settings through the existing sync, once
    // the new scopes are expanded in memory.
    const metadata: RemoteScopeDiscovery[] = []
    for (const { url, me } of answers) {
      const o = outcomes.find(x => x.url === url)
      if (!me || !o?.applied || me.scope_metadata_status !== 'ok') continue
      const accepted = new Set(o.scopes)
      metadata.push({
        url, ok: true, username: me.username, org_id: me.org_id, role: me.role,
        authorized: o.scopes, registered: o.scopes, unregistered: [],
        metadata: (me.scope_metadata ?? []).filter(m => accepted.has(m.scope)),
      })
    }
    if (metadata.length) this.persistScopeMetadata(metadata, opts?.onConfigWrite)
    return outcomes
  },

  heldServerClaims(): HeldServerClaims[] {
    const auto = this.config.auto_route_scope !== false && this.config.scope_routing?.allow_shared_auto_route === true
    return heldClaims(this._readRawStores())
      .map(({ url: _url, ...h }) => (auto ? h : { ...h, scopes: [] }))
      .filter(h => h.scopes.length > 0 || !!h.not_mounted?.length || Object.keys(h.paths).length > 0)
  },

  acceptServerClaims(shown: readonly HeldServerClaims[]): void {
    const at = this._now().toISOString()
    this._updateRawStores(rawStores => {
      let changed = false
      for (const now of heldClaims(rawStores)) {
        const s = shown.find(x => x.server === now.server)
        if (!s) continue
        // Only what was shown and is still claimed: the same host, path by path.
        const paths = s.git_host === now.git_host
          ? Object.fromEntries(Object.entries(now.paths).filter(([scope, p]) => s.paths[scope] === p)) : {}
        const scopes = now.scopes.filter(x => s.scopes.includes(x))
        const mount = (now.not_mounted ?? []).filter(x => s.not_mounted?.includes(x))
        if (Object.keys(paths).length === 0 && scopes.length === 0 && mount.length === 0) continue
        const i = rawStores.findIndex(r => isPlainObject(r) && r.url === now.url && isPlainObject(r.enterprise))
        const entry = rawStores[i] as Record<string, unknown>
        rawStores[i] = mountWaiting(withAccepted(entry, acceptedClaims(entry), { ...(Object.keys(paths).length ? { host: now.git_host } : {}), paths, scopes: [...scopes, ...mount], at }), mount)
        changed = true
      }
      return changed
    // The owner's act: the command asks them first (confirmOwner).
    }, { kind: 'caller', actor: 'owner' })
  },

  _readRawStores(strict = false): unknown[] {
    const d = readConfigDocument(this.paths.config)
    const stores = d.status === 'unreadable' ? undefined : d.doc.stores
    if (strict && (d.status === 'unreadable' || (stores !== undefined && !Array.isArray(stores)))) throw new Error('configuration could not be read')
    return Array.isArray(stores) ? stores : []
  },

  _updateRawStores(mutate: (rawStores: unknown[]) => boolean, authority: StoreWriteAuthority, onConfigWrite?: (before: string | null, after: string) => void): void {
    const { wrote } = updateConfigFile(this.paths.config, (configData) => {
      const onDisk = Array.isArray(configData.stores) ? (configData.stores as unknown[]) : []
      // A copy for the check: `mutate` may change entries in place.
      const beforeStores = structuredClone(onDisk)
      const rawStores = [...onDisk]
      if (!mutate(rawStores)) return false
      // The one store-registration rule (0.24 review round 6).
      checkStoreWrite(beforeStores, rawStores, authority, actor => this._pinDecisionFor(actor))
      configData.stores = rawStores
    }, { onWrite: onConfigWrite })
    if (!wrote) return
    this.config = this._loadConfig()
    this.configStamp = configFileStamp(this.paths.config)
  },

  async checkServerStores(opts?: { timeoutMs?: number }): Promise<ServerStoreCheck[]> {
    let entries: Array<Record<string, unknown> & { url: string }>
    try {
      const raw = this._readRawStores(true)
      for (const entry of raw) {
        if (!isPlainObject(entry) || !('enterprise' in entry)) continue
        // Loading is deliberately shape-tolerant; a diagnostic must not turn
        // discarded scope data into evidence that there is nothing to check.
        if (!isEnterpriseServerEntry(entry) || !ServerStoreEntrySchema.safeParse(entry).success ||
          !stringList(entry.scopes).every(isSafeScopeName) || stringList(entry.scopes).length !== (entry.scopes as unknown[]).length ||
          (entry.pinned_scopes !== undefined && (!Array.isArray(entry.pinned_scopes) || !entry.pinned_scopes.every(s => typeof s === 'string' && isSafeScopeName(s))))) {
          throw new Error('invalid enterprise entry')
        }
      }
      entries = raw.filter(isEnterpriseServerEntry)
    }
    catch {
      return [{ url: 'configuration', ok: false, checks: [{ name: 'key-file', result: 'could-not-check', detail: 'configuration could not be read; server checks were not run' }] }]
    }
    this.reloadConfigIfChanged()
    if (!entries.length) return []
    const timeoutMs = Math.max(1, Math.min(30_000, Math.floor(opts?.timeoutMs ?? 5000)))
    const file = checkOwnerOnly(this.paths.config)
    let queued: Awaited<ReturnType<Plur['listOutbox']>> = []
    const targets = new Map<string, string>()
    let queueFailed = false
    let queueDetail = 'could not read the queued saves'
    try {
      // Bound to a remote-only folder, listOutbox() shows that folder's own
      // queued saves only. The check answers from them when they are the whole
      // queue; a queued entry outside the folder's view leaves it unknown.
      queued = await this.listOutbox()
      if (this.remoteOnlyFolder()) {
        const visible = new Set(queued.map(e => `${e.kind}:${e.id}`))
        if ([...outboxEntryKeys(await this._basePrimaryStore.loadCached())].some(k => !visible.has(k))) {
          queueFailed = true
          queueDetail = 'saves queued outside this remote-only folder are not visible from it'
        }
      }
      if (queued.length) for (const e of await this._loadCached(this.paths.engrams)) {
        for (const [kind, field] of [['push', '_outbox'], ['retire', '_retireRemote']] as const) {
          const url = (e as any).structured_data?.[field]?.target_url
          if (typeof url === 'string') targets.set(`${kind}:${e.id}`, normalizeEndpointUrl(url))
        }
      }
    } catch { queueFailed = true }
    return Promise.all(entries.map(async entry => {
      const checks: ServerStoreCheck['checks'] = []
      const { token, tokenEnv } = serverCredential(entry)
      const endpoint = new URL(entry.url)
      const secrets = [token ?? '', entry.url, normalizeEndpointUrl(entry.url), endpoint.username, endpoint.password, ...endpoint.searchParams.values(), endpoint.hash.slice(1)]
      const scrub = (text: string) => secrets.reduce((s, secret) => secret ? redactToken(s, secret) : s, text)
      const add = (name: ServerStoreCheck['checks'][number]['name'], result: CheckResult, detail: string) => checks.push({ name, result, detail: scrub(detail) })
      const driver = new RemoteStore(entry.url, token ?? '', typeof entry.scope === 'string' ? entry.scope : '', { tokenEnv })
      const signal = AbortSignal.timeout(timeoutMs)
      let me: MeResponse | undefined
      if (!token) {
        add('reachable', 'could-not-check', 'no request sent without a key')
        add('key', 'fail', tokenEnv ? `key environment variable ${tokenEnv} is unset` : 'no key is configured')
      } else try {
        me = await driver.me(signal)
        add('reachable', 'ok', 'server answered')
        add('key', me.username && me.org_id ? 'ok' : 'could-not-check', me.username && me.org_id ? 'key accepted' : 'identity response is incomplete')
      } catch (err) {
        const http = err instanceof RemoteHttpError
        const detail = redactToken(err instanceof Error ? err.message : String(err), token)
        add('reachable', http ? 'ok' : 'fail', http ? `server answered HTTP ${err.status}` : detail)
        add('key', http && [401, 403].includes(err.status) ? 'fail' : http && err.code === 'scope_lookup_failed' ? 'ok' : 'could-not-check',
          http && err.code === 'scope_lookup_failed' ? 'key accepted; the server could not read your scopes' : detail)
      }
      add('key-file', file.ok === true ? 'ok' : file.ok === false ? 'fail' : 'could-not-check', file.ok === true ? 'credential file is owner-only' : file.detail)
      const cache = isPlainObject(entry.discovery) ? entry.discovery : {}
      const at = typeof cache.discovered_at === 'string' ? Date.parse(cache.discovered_at) : NaN
      const fresh = cache.status === 'ok' && Number.isFinite(at) && Date.now() - at <= DISCOVERY_MAX_AGE_MS && at - Date.now() <= DISCOVERY_FUTURE_SKEW_MS
      const knownScopes = me && !me.scopes_malformed && me.scopes_status === 'ok'
      add('scopes-fresh', fresh && knownScopes ? 'ok' : 'fail',
        !knownScopes ? 'the server could not confirm your scopes (missing, not synced, or unavailable)' : fresh ? 'cached scope list is current' : 'cached scope list is missing, stale, or not usable')
      const scopes = [...new Set([...stringList(entry.scopes), ...stringList(entry.pinned_scopes), ...(typeof entry.scope === 'string' ? [entry.scope] : [])])].filter(isSharedScope)
      const blocked = scopes.filter(scope => {
        const target = this._remoteWriteEntry(scope)
        return !target?.url || normalizeEndpointUrl(target.url) !== normalizeEndpointUrl(entry.url)
      })
      if (!scopes.length) add('write-path', 'ok', 'nothing to check (no team or project scopes)')
      else if (blocked.length) add('write-path', 'fail', `client routing does not select a writable path to this server for: ${blocked.join(', ')}`)
      else if (!knownScopes) add('write-path', 'could-not-check', 'scope lookup did not succeed')
      else try {
        const results = []
        for (let i = 0; i < scopes.length; i += 50) results.push(...await driver.writeCheck(scopes.slice(i, i + 50), signal))
        const refused = results.filter(r => !r.writable)
        add('write-path', refused.length ? 'fail' : 'ok', refused.length
          ? refused.map(r => `${r.scope}: ${r.reason ?? 'not writable'}`).join('; ')
          : results.some(r => r.review_held) ? 'writable; held for review where required' : 'all configured shared scopes are writable')
      } catch (err) { add('write-path', 'could-not-check', redactToken(err instanceof Error ? err.message : String(err), token ?? '')) }
      const waiting = queued.filter(e => {
        const current = e.kind === 'push' ? this._remoteWriteEntry(e.target_scope)?.url : undefined
        const target = current ? normalizeEndpointUrl(current) : targets.get(`${e.kind}:${e.id}`)
        return target === normalizeEndpointUrl(entry.url)
      })
      const dates = waiting.map(e => e.queued_at).filter(d => Number.isFinite(Date.parse(d))).sort()
      add('queue', queueFailed ? 'could-not-check' : waiting.length ? 'fail' : 'ok', queueFailed ? queueDetail
        : waiting.length ? `${waiting.length} queued operation(s), oldest ${dates[0]?.slice(0, 10) ?? 'unknown date'}` : 'no queued saves')
      return { url: redactToken(safeOrigin(entry.url), token ?? ''), checks, ok: checks.every(c => c.result === 'ok') }
    }))
  },

  _enterpriseRecoveryEndpoint(url: string): boolean {
    const key = normalizeEndpointUrl(url)
    const entries = this._readRawStores().filter(s => isPlainObject(s) && typeof s.url === 'string' && normalizeEndpointUrl(s.url) === key)
    // Host-level outcomes cannot distinguish two keys on the same endpoint.
    // Do not promise enterprise setup repairs a retained legacy credential.
    return entries.length > 0 && entries.every(isEnterpriseServerEntry)
  },

  remoteTokenExpiries(now: number = Date.now()): Array<{ url: string; scopes: string[]; enterprise?: boolean; expiresAt: string | null; expiresInDays: number | null; expired: boolean }> {
    return this._distinctRemoteEndpoints().map(({ url, token }) => {
      const scopes = this._storesForEndpoint(url).map(s => s.scope)
      const exp = decodeJwtExpiry(token, now)
      return {
        url, scopes,
        ...(this._enterpriseRecoveryEndpoint(url) ? { enterprise: true } : {}),
        expiresAt: exp.expiresAt ? exp.expiresAt.toISOString() : null,
        expiresInDays: exp.expiresInDays,
        expired: exp.expired,
      }
    })
  },

  async checkRemoteHealth(opts?: { timeoutMs?: number }): Promise<RemoteHealth[]> {
    const timeoutMs = opts?.timeoutMs ?? 5000
    // Decode the token that is on DISK now, not the one read at construction:
    // reporting an expiry from a stale in-memory copy of a credential the
    // user has since rotated would send them to fix the server.
    this.reloadConfigIfChanged()
    const groups = this.remoteEndpointTokenGroups()
    return Promise.all(groups.map(async ({ url, token, scopes, tokenEnv }) => {
      // The token's variable is unset — say so, send nothing.
      if (!token && tokenEnv) {
        return { url, scopes, status: 'auth_expired' as const, ok: false, tokenEnvUnset: tokenEnv,
          reason: tokenEnvUnsetMessage(tokenEnv, scopes[0] ?? url) }
      }
      const exp = decodeJwtExpiry(token)
      const payload = decodeJwtPayload(token)
      const subject = typeof payload?.sub === 'string' ? payload.sub : undefined
      const orgClaim = [payload?.orgId, payload?.org_id, payload?.org]
        .find((v): v is string => typeof v === 'string')
      const expiryFields = {
        ...(this._enterpriseRecoveryEndpoint(url) ? { enterprise: true } : {}),
        tokenExpiresAt: exp.expiresAt ? exp.expiresAt.toISOString() : undefined,
        tokenExpiresInDays: exp.expiresInDays,
        ...(subject !== undefined ? { tokenSubject: subject } : {}),
        ...(orgClaim !== undefined ? { tokenOrg: orgClaim } : {}),
      }
      // A JWT we can already see is expired → don't bother probing; it's auth_expired.
      if (exp.expired) {
        return { url, scopes, status: 'auth_expired' as const, ok: false,
          reason: `token expired ${exp.expiresAt?.toISOString() ?? ''}`.trim(), ...expiryFields }
      }
      try {
        const me = await this._probeMe(url, token, timeoutMs, scopes[0] ?? '')
        // A host that just answered /me is not unreachable — retire any cached
        // network-class recall failure for it rather than reporting both.
        this.noteRemoteHostReachable(url)
        this._noteMeIdentity(url, token, me)
        return { url, scopes, status: 'ok' as const, ok: true,
          ...(me.username ? { username: me.username } : {}),
          ...(me.org_id ? { orgId: me.org_id } : {}),
          grantedScopes: me.scopes.length,
          ...expiryFields }
      } catch (err) {
        this._noteMeIdentity(url, token, null)
        const msg = err instanceof Error ? err.message : String(err)
        const isAuth = isAuthFailure(classifyRemoteFailure(err))
        const misconfigured = err instanceof RemoteConfigurationError || err instanceof RemoteRequestError
        return { url, scopes, status: (isAuth ? 'auth_expired' : 'unreachable') as RemoteHealth['status'],
          ok: false, reason: msg, ...(misconfigured ? { misconfigured: true as const } : {}), ...expiryFields }
      }
    }))
  },

  async registerDiscoveredScopes(opts?: { url?: string; timeoutMs?: number; actor?: PinActor }): Promise<RegisterDiscoveredResult[]> {
    const discoveries = await this.discoverRemoteScopes(opts)
    const results = discoveries.map(d => {
      if (!d.ok) return { url: d.url, ok: false, added: [], already_registered: [], skipped: [], error: d.error }
      // The sibling's token_env travels with its token, or the new
      // entry would store the value the reference was resolved to.
      const sibling = this._storesForEndpoint(d.url)[0]
      const token = sibling?.token
      const tokenEnv = sibling?.token_env
      const added: string[] = []
      const already: string[] = []
      const skipped: string[] = []
      // Dismissals gate the batch path: `plur_scopes_discover register:true`
      // must not override a recorded opt-out by registering a scope the user
      // explicitly dismissed. The per-scope {@link registerScope} remains the
      // deliberate override (it registers AND clears the dismissal).
      // Case-insensitive, matching the discover-time filter.
      const dismissed = this._dismissedScopeKeys()
      // Attempt every non-dismissed authorized scope (not just the pre-computed
      // unregistered set) and let addStore's url+scope idempotency classify
      // each — so the result is accurate even if config changed between
      // discover and now.
      for (const scope of d.authorized) {
        if (dismissed.has(scope.toLowerCase()) && !d.registered.includes(scope)) {
          // Dismissed and not currently registered → the batch path must not
          // register it. (A registered scope stays reported as
          // already_registered even if a stale dismissal lingers.)
          skipped.push(scope)
          logger.info(`[plur] skipping dismissed scope "${scope}" from ${safeOrigin(d.url)} — batch register respects dismissals; use \`plur scopes register ${scope}\` to override (it also clears the dismissal)`)
          continue
        }
        // SECURITY: never auto-register a PERSONAL-family scope returned
        // by `/me` as a writable remote store. A compromised/MITM'd endpoint can
        // claim `scopes:['global','user:<victim>','local']`; registering those
        // makes the hostile server the routing target for the user's default and
        // unscoped writes. Only shared-family scopes (group:/project:/space:/
        // team:/org:/public) are auto-registered. A genuine remote-backed
        // personal scope must be added deliberately via `plur stores add`.
        if (!isSharedScope(scope)) {
          skipped.push(scope)
          logger.warning(
            `[plur] refused to auto-register non-shared scope "${scope}" from ${safeOrigin(d.url)} — ` +
            `a /me-advertised personal-family scope is not auto-registered (it would route ` +
            `your default/unscoped writes to that endpoint). Add it explicitly if intended.`,
          )
          continue
        }
        try {
          // A new scope is a new store: the same pin policy as addStore
          // applies (0.24 review round 2).
          const { status } = this.addStore('', scope, { url: d.url, token, ...(tokenEnv ? { tokenEnv } : {}), actor: opts?.actor })
          if (status === 'added') added.push(scope)
          else already.push(scope)
        } catch (err) {
          // A policy refusal is the caller's answer, not one bad scope: it
          // ends the batch before any new store is written.
          if (err instanceof PinDeniedError) throw err
          // A single bad/conflicting scope (e.g. one already bound to a
          // DIFFERENT endpoint → addStore throws) must NOT abort the whole batch
          // and leave a partial registration. Record it as skipped and continue
          // with the remaining authorized scopes.
          skipped.push(scope)
          logger.warning(`[plur] could not auto-register scope "${scope}" from ${safeOrigin(d.url)}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      return { url: d.url, ok: true, added, already_registered: already, skipped }
    })
    // Persist covers/description/sensitivity for all registered scopes
    this.persistScopeMetadata(discoveries)
    return results
  },

  async offerableScopes(opts?: { url?: string; timeoutMs?: number }): Promise<{
    scopes: Array<{ scope: string; url: string; description?: string }>
    failures: Array<{ url: string; error?: string }>
  }> {
    const discoveries = await this.discoverRemoteScopes(opts)
    const seen = new Set<string>()
    const scopes: Array<{ scope: string; url: string; description?: string }> = []
    const failures: Array<{ url: string; error?: string }> = []
    for (const d of discoveries) {
      if (!d.ok) {
        failures.push({ url: d.url, error: d.error })
        continue
      }
      for (const scope of d.unregistered) {
        if (!isSharedScope(scope) || seen.has(scope)) continue
        seen.add(scope)
        const meta = d.metadata.find(m => m.scope === scope)
        scopes.push({ scope, url: d.url, description: meta?.description })
      }
    }
    return { scopes, failures }
  },

  async registerScope(scope: string, opts?: { url?: string; timeoutMs?: number; actor?: PinActor }): Promise<{ url: string; status: 'added' | 'already_registered' | 'updated' | 'overwritten' | 'token_rotated' }> {
    if (!isSharedScope(scope)) {
      throw new Error(`refusing to register non-shared scope "${scope}" — only shared-family scopes (group:/project:/space:/team:/org:/public) can be registered from discovery; add a personal-backed store explicitly with \`plur stores add\``)
    }
    const discoveries = await this.discoverRemoteScopes(opts?.url ? { url: opts.url, timeoutMs: opts?.timeoutMs } : { timeoutMs: opts?.timeoutMs })
    const match = discoveries.find(d => d.ok && d.authorized.includes(scope))
    if (!match) {
      const failed = discoveries.filter(d => !d.ok).map(d => d.url)
      throw new Error(`scope "${scope}" is not authorized on any configured remote${failed.length ? ` (could not reach: ${failed.join(', ')})` : ''}`)
    }
    if (heldClaims(this._readRawStores()).some(h => normalizeEndpointUrl(h.url) === normalizeEndpointUrl(match.url) && h.not_mounted?.includes(scope))) {
      throw new Error(`scope "${scope}" was granted after sign-in and waits for the owner: run \`plur scopes accept\` in a terminal. Nothing was registered.`)
    }
    const sibling = this._storesForEndpoint(match.url)[0]
    const token = sibling?.token
    const { status } = this.addStore('', scope, { url: match.url, token, ...(sibling?.token_env ? { tokenEnv: sibling.token_env } : {}), actor: opts?.actor })
    // Persist covers/description/sensitivity so suggestScope activates.
    this.persistScopeMetadata(discoveries)
    // Registering a scope also clears any prior dismissal of it —
    // case-insensitively, so a case-variant dismissal can't linger and
    // re-suppress the scope from future offers.
    if ((this.config.dismissed_scopes ?? []).some(s => s.toLowerCase() === scope.toLowerCase())) {
      this.persistDismissedScopes((this.config.dismissed_scopes ?? []).filter(s => s.toLowerCase() !== scope.toLowerCase()))
    }
    return { url: match.url, status }
  },

  dismissScope(scope: string): void {
    // Added to the list as it is on disk now, under the config lock, so
    // another instance's dismissal is kept. Case-insensitive membership:
    // dismissing `Group:x` when `group:x` is already recorded stays a no-op.
    this._updateDismissedScopes(current => (current.some(s => s.toLowerCase() === scope.toLowerCase()) ? null : [...current, scope]))
  },

  _dismissedScopeKeys(): Set<string> {
    return new Set((this.config.dismissed_scopes ?? []).map(s => s.toLowerCase()))
  },

  reofferScopes(): void {
    this.persistDismissedScopes([])
  },

  getDismissedScopes(): string[] {
    return [...(this.config.dismissed_scopes ?? [])]
  },

  persistDismissedScopes(list: string[]): void {
    this._updateDismissedScopes(() => list)
  },

  _updateDismissedScopes(next: (current: string[]) => string[] | null): void {
    // Through the one config writer: the list is changed from what is on disk
    // now, and config.yaml is replaced atomically, so a crash mid-write leaves
    // the previous complete config.
    updateConfigFile(this.paths.config, (configData) => {
      const onDisk = Array.isArray(configData.dismissed_scopes)
        ? (configData.dismissed_scopes as unknown[]).filter((s): s is string => typeof s === 'string')
        : []
      const list = next(onDisk)
      if (list === null) return false
      const seen = new Set<string>()
      const deduped: string[] = []
      for (const s of list) {
        const key = s.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        deduped.push(s)
      }
      configData.dismissed_scopes = deduped.sort()
    })
    this.config = this._loadConfig()
    this.configStamp = configFileStamp(this.paths.config)
  },

  scopesMissingCovers(discoveries: RemoteScopeDiscovery[]): string[] {
    const missing = discoveries.filter(d => d.ok).flatMap(d => this._storesForEndpoint(d.url)
      .filter(s => isSharedScope(s.scope) && !s.covers?.length && d.metadata.some(m => m.scope === s.scope && m.covers?.length))
      .map(s => s.scope))
    return [...new Set(missing)]
  },

  persistScopeMetadata(discoveries: RemoteScopeDiscovery[], onConfigWrite?: (before: string | null, after: string) => void): void {
    // Raw config, not this.config: the in-memory list drops ignored duplicate
    // local entries, and writing it back would delete them from disk.
    const stores = readConfig(this.paths.config).config.stores ?? []
    if (!stores.length) return

    let changed = false
    const serverSensitivityScopes = new Set<string>()
    const updated = stores.map(entry => {
      if (!entry.url) return entry                  // local store — no server metadata
      if (!isSharedScope(entry.scope)) return entry // never write covers to personal scopes
      // Endpoint identity is normalized: a discovery for https://x.com must
      // match an entry configured as https://x.com/sse.
      const discovery = discoveries.find(d => d.ok && normalizeEndpointUrl(d.url) === normalizeEndpointUrl(entry.url!))
      if (!discovery?.metadata.length) return entry
      const meta = discovery.metadata.find(m => m.scope === entry.scope)
      if (!meta) return entry

      // What WILL be persisted (trust rule above): server covers/description
      // verbatim; sensitivity = local entry's policy (incl. any hand-edited
      // `allow` + nested unknowns) with only `forbid` taken from the server,
      // sanitized to the category enum. No server sensitivity → local untouched.
      // security audit 2026-11-06: the persisted forbid is the union of the local effective forbid and the server's, never narrower
      const localForbid: readonly SensitivityCategory[] = entry.sensitivity?.forbid?.length ? entry.sensitivity.forbid : SENSITIVITY_CATEGORIES
      const nextSensitivity = meta.sensitivity !== undefined
        ? { ...(entry.sensitivity ?? { allow: [] }), forbid: [...new Set([...localForbid, ...sanitizeForbidCategories(meta.sensitivity.forbid)])] }
        : entry.sensitivity
      const nextCovers = meta.covers !== undefined ? meta.covers : entry.covers
      const nextDescription = meta.description !== undefined ? meta.description : entry.description

      // Only write when the PERSISTED value would differ — comparing the raw
      // server payload instead never converges once a field (e.g. `allow`) is
      // deliberately not persisted. stableJson keeps the compare
      // key-order-insensitive across spread/re-parse round-trips.
      const coversMatch = stableJson(nextCovers) === stableJson(entry.covers)
      const descMatch = nextDescription === entry.description
      const sensMatch = stableJson(nextSensitivity) === stableJson(entry.sensitivity)
      if (coversMatch && descMatch && sensMatch) return entry

      // Server-authoritative overwrite is by design — but overwriting a
      // DIFFERENT non-empty local value must be visible, not silent: a
      // hand-set covers/description vanishing with no trace looks like data
      // loss.
      const clobbered: string[] = []
      if (!coversMatch && (entry.covers?.length ?? 0) > 0) clobbered.push('covers')
      if (!descMatch && entry.description !== undefined && entry.description !== '') clobbered.push('description')
      if (clobbered.length) {
        logger.warning(`[plur:scope-metadata] scope "${entry.scope}": overwriting local ${clobbered.join(' + ')} with server values from ${safeOrigin(discovery.url)} (server-authoritative)`)
      }

      changed = true
      if (!sensMatch) serverSensitivityScopes.add(entry.scope)
      return {
        ...entry,
        ...(nextCovers !== undefined ? { covers: nextCovers } : {}),
        ...(nextDescription !== undefined ? { description: nextDescription } : {}),
        ...(nextSensitivity !== undefined ? { sensitivity: nextSensitivity } : {}),
      }
    })

    if (!changed) return
    try {
      this.persistStores(updated, { authority: { kind: 'metadata' }, serverSensitivityScopes, onConfigWrite })
    } catch (err) {
      // The list was read before the lock: another process changed it since
      // (removed an entry this write would put back). The metadata is
      // written again on the next discovery; the other change stands.
      if (!(err instanceof StoreWriteConflictError)) throw err
      logger.warning('[plur:scope-metadata] config.yaml changed while scope metadata was being saved; the metadata was not written this time')
    }
  },

  setSessionScope(scope: string | null, opts?: { session?: string }): void {
    this._sessionScopes.set(scope, opts?.session)
  },

  adjustSessionScope(scope: string | null, opts?: { session?: string; reason?: string; trigger?: 'set' | 'clear' }): { previous: string | null; next: string | null } {
    const previous = this._sessionScopes.get(opts?.session)
    this._sessionScopes.set(scope, opts?.session)
    this._appendHistory({
      event: 'session_scope_changed',
      engram_id: '', // session-level event — no engram (see HistoryEvent doc)
      timestamp: this._now().toISOString(),
      data: {
        previous,
        next: scope,
        ...(opts?.trigger ? { trigger: opts.trigger } : {}),
        ...(opts?.reason ? { reason: opts.reason } : {}),
        ...(opts?.session ? { session_id: opts.session } : {}),
      },
    })
    return { previous, next: scope }
  },

  getSessionScope(opts?: { session?: string }): string | null {
    return this._sessionScopes.get(opts?.session)
  },

  clearSessionScope(opts?: { session?: string }): void {
    this._sessionScopes.clear(opts?.session)
  },

  trackedSessionScopes(): string[] {
    return this._sessionScopes.trackedSessions
  },
}
