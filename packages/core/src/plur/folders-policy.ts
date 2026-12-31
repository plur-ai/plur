import * as fs from 'fs'
import yaml from 'js-yaml'
import { homedir, tmpdir } from 'os'
import { basename, dirname, join, resolve } from 'path'
import { PlurError } from '../errors.js'
import { walkUpToCeiling } from '../fs-walk.js'
import { namespaceEngramId } from '../engrams.js'
import { plurCommand } from '../shell.js'
import {
    answerFolderNotNow as _answerFolderNotNow,
    endFolderNonceSession as _endFolderNonceSession,
    hasOwnFolderDecision as _hasOwnFolderDecision,
    issueFolderNonce as _issueFolderNonce,
    isTrustedInMap as _isTrustedInMap,
    loadFolderMap as _loadFolderMap,
    removeFolderEntry as _removeFolderEntry,
    resolveFolderPolicy as _resolveFolderPolicy,
    setFolderEntry as _setFolderEntry,
    type FolderAnswer,
    type FolderChange,
    type FolderEntry,
    type FolderPolicy,
} from '../folders.js'
import { loadGitScopeSources, type GitScopeOutcome, type GitScopeSource } from '../git-origin.js'
import type { Plur } from '../index.js'
import { PinDeniedError, type PinActor } from '../pin-policy.js'
import { logger } from '../logger.js'
import { canonicalize } from '../project-config.js'
import { hasRestrictedReaders } from '../readers.js'
import {
    RemoteOnlyWriteError,
    type RemoteOnlyBinding,
    type RemoteOnlyRefusal
} from '../remote-only.js'
import { formatServerSessionLine, type ServerSessionState } from '../save-destination.js'
import type { Engram } from '../schemas/engram.js'
import { escapedPath } from '../folder-ask.js'
import { scopeLockRefusal, type ScopeLock } from '../scope-lock.js'
import { isStorelessScope } from '../scope-target.js'
import { isScopeWithin, isSharedScope } from '../scope-util.js'
import { resolveScopeTarget } from '../store-resolver.js'
import { isQueuedForFolder } from '../store/remote-only-store-guard.js'
import { normalizeEndpointUrl, type RemoteStore } from '../store/remote-store.js'
import type { LearnContext } from '../types.js'
import { YamlPrimaryStore } from '../store/yaml-primary-store.js'
import {
    coveringTrustedAncestor as _coveringTrustedAncestor,
    isDirectoryTrusted as _isDirectoryTrusted,
    listTrustedDirectories as _listTrustedDirectories,
    trustDirectory as _trustDirectory,
    untrustDirectory as _untrustDirectory,
} from '../trust.js'
import { isEnterpriseServerEntry, isPlainObject, isUnder, REMOTE_PROBE_TIMEOUT_MS } from './helpers.js'

/**
 * A history event's `data` with only metadata kept (remote-only): numbers,
 * booleans and null; strings only under keys that hold ids, scopes, states
 * or kinds; arrays of such strings under those keys. Anything else is left
 * out, so a new free-text field is never recorded by default.
 */
export function metadataOnly(data: Record<string, unknown>): Record<string, unknown> {
  const SAFE = /^(id|ids|engram_id|engram_ids|.*_id|.*_ids|scope|scopes|.*_scope|.*_scopes|store|stores|signal|status|.*_status|state|kind|type|mode|event|operation|op|hash|.*_hash)$/
  // `source` is an enum-like tag on most events ('inject', 'session_start'),
  // but free text on some: kept only when it is one token.
  const TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(data ?? {})) {
    if (v === null || typeof v === 'number' || typeof v === 'boolean') out[k] = v
    else if (SAFE.test(k) && typeof v === 'string' && v.length <= 200 && !/[\r\n]/.test(v)) out[k] = v
    else if (k === 'source' && typeof v === 'string' && TOKEN.test(v)) out[k] = v
    else if (SAFE.test(k) && Array.isArray(v) && v.every(x => typeof x === 'string' && x.length <= 200 && !/[\r\n]/.test(x))) out[k] = v
  }
  return out
}

export interface FoldersPolicyMethods {
  /** Whether this instance runs cwd store discovery. */
  autoDiscoveryEnabled(): boolean

  /** True when `dir` or an ancestor was explicitly trusted (`plur trust`). */
  isDirectoryTrusted(dir: string): boolean

  /** Grant trust to `dir` (`plur trust`) and return its canonicalized path. */
  trustDirectory(dir: string, options?: { nonce?: string; session?: string }): string

  /** Revoke trust from `dir` (`plur untrust`); returns whether an entry was removed. */
  untrustDirectory(dir: string): boolean

  /** List every directory this user has explicitly trusted. */
  listTrustedDirectories(): string[]

  /** Trusted entry (`dir` or covering ancestor) making `isDirectoryTrusted(dir)` true, or null. */
  coveringTrustedAncestor(dir: string): string | null

  /** Resolve PLUR's policy for `dir` from the folder map, `.plur.yaml`, and project MCP configs. */
  resolveFolderPolicy(dir: string, options?: { home?: string; readOnly?: boolean }): FolderPolicy

  gitScopeSources(): GitScopeSource[]

  folderDefaultScope(dir: string): { mode: FolderPolicy['mode']; scope: string | null; git: GitScopeOutcome | null }

  /** Cached server status lines for session start; async because primary outbox storage is async. */
  serverSessionLines(dir: string, admittedPolicy?: FolderPolicy): Promise<string[]>

  /** Resolve `dir`'s folder policy and bind this instance to it (activates remote-only mode when required). */
  bindFolder(dir: string, options?: { home?: string }): FolderPolicy

  /** Bind this instance to an already-resolved folder policy (sets or clears remote-only mode). */
  bindFolderPolicy(dir: string, policy: FolderPolicy): void

  /** Bind to an unresolvable folder: fails closed so nothing is read or written until a later bind succeeds. */
  bindFolderUnresolved(dir: string, why: string): void

  /**
   * Return a lightweight immutable scoped view of this `Plur` instance bound to `dir`
   * (sharing the same underlying `EngineRuntime` without mutating the parent instance).
   */
  forFolder(dir: string, policy?: FolderPolicy, options?: { home?: string }): Plur

  /**
   * Return a lightweight immutable scoped view of this `Plur` instance bound to an
   * already-resolved folder policy without mutating the parent instance.
   */
  forFolderPolicy(dir: string | null, policy: FolderPolicy): Plur

  /** @internal */
  _assertMutableBinding(): void

  /** @internal */
  _remoteOnlyError(refusal: RemoteOnlyRefusal, requested?: string, detail?: string): RemoteOnlyWriteError

  /** @internal Remote-only: refuse `op` on a personal row; lookups never answer from personal rows. */
  _remoteOnlyRefuseLocalRow(id: string, op: string, scope?: string): Promise<void>

  /** @internal */
  _remoteOnlyRefuseLocalStore(op: string): void

  /** @internal */
  _remoteOnlyVisible(): Promise<Engram[]>

  /** @internal */
  _queuedStaysRemote(e: Engram): RemoteOnlyWriteError

  /** The remote-only folder this instance is bound to, or null. */
  remoteOnlyFolder(): RemoteOnlyBinding | null

  /** The scope lock of the folder this instance is bound to, or null. */
  folderScopeLock(): ScopeLock | null

  /** Why a save naming `scope` is refused in the locked folder this instance is bound to, or null. */
  scopeLockProblem(scope: string | undefined): string | null

  /** Why `scope` is a team scope nobody set up: no store has it, no active memory here uses it, and it is not in `alsoKnown`. Null when it is fine. */
  teamScopeProblem(scope: string, alsoKnown?: readonly string[]): Promise<string | null>

  /** @internal The context a save in a locked folder gets: the folder's scope, or a refusal. */
  _scopeLockedContext<T extends LearnContext>(context: T | undefined): T | undefined

  /** The folder map entries, in file order. */
  listFolders(): FolderEntry[]

  /** Record a folder decision (`plur folders set`); throws `FolderMapError` on refusal. */
  setFolder(folder: string, change: FolderChange, options?: { nonce?: string; session?: string; home?: string; literal?: boolean; refuseCoveringHome?: boolean }): FolderEntry

  /** Remove the exact entry for `folder` (`plur folders rm`). */
  removeFolder(folder: string, options?: { nonce?: string; session?: string }): boolean

  /** Issue a single-use nonce authorizing `answer` on `folder` for `sessionId`'s ask flow. */
  issueFolderNonce(sessionId: string, folder: string, answer: FolderAnswer, options?: { home?: string; literal?: boolean; bindSession?: boolean }): string

  /** Expire every folder nonce of `sessionId` (call at session end). */
  endFolderNonceSession(sessionId: string): void

  /** Consume a "not now" ask-flow nonce for `folder` without writing to the folder map. */
  notNowFolder(folder: string, options: { nonce: string; session?: string }): void

  /** @internal */
  _discoverySkippedForTempRoot(): boolean

  /** @internal */
  _discoveryCandidates(startDir: string): Array<{ dir: string; typed: string | null; candidate: string; key: string }>

  /** @internal */
  _startFolderOff(startDir: string): boolean

  /** Register `.plur/engrams.yaml` stores for folders with explicit decisions on the walk from `cwd`. */
  autoDiscoverStores(cwd?: string, opts?: { actor?: PinActor }): Array<{ path: string; scope: string }>

  /** Read-only preview of project stores {@link autoDiscoverStores} would register from `cwd`. */
  pendingProjectStores(cwd?: string): Array<{ path: string; scope: string }>

  /** @internal */
  _decidedProjectStores(cwd?: string): Array<{ path: string; scope: string; key: string }>

  /** Project stores discovered from `cwd` whose folder has no own decision (not auto-registered). */
  skippedProjectStores(cwd?: string): Array<{ path: string; folder: string }>

  /** @internal */
  _remoteOnlyWalkAllows(scope: string, requested?: string): boolean

  /** @internal */
  _remoteRowOwnedByTeam(driver: RemoteStore, serverId: string): Promise<boolean>

  /** @internal */
  _isDeliverableTeamScope(scope: string): boolean

  /** @internal */
  _remoteOnlyContext<T extends LearnContext>(context: T | undefined): T | undefined
}

export const foldersPolicyMethods: FoldersPolicyMethods & ThisType<Plur> = {
  autoDiscoveryEnabled(): boolean {
    return this._autoDiscover
  },

  isDirectoryTrusted(dir: string): boolean {
    return _isDirectoryTrusted(dir, this.paths.root)
  },

  trustDirectory(dir: string, options?: { nonce?: string; session?: string }): string {
    return _trustDirectory(dir, this.paths.root, options)
  },

  untrustDirectory(dir: string): boolean {
    return _untrustDirectory(dir, this.paths.root)
  },

  listTrustedDirectories(): string[] {
    return _listTrustedDirectories(this.paths.root)
  },

  coveringTrustedAncestor(dir: string): string | null {
    return _coveringTrustedAncestor(dir, this.paths.root)
  },

  resolveFolderPolicy(dir: string, options?: { home?: string; readOnly?: boolean }): FolderPolicy {
    return this._runtime.folderPolicy.resolve(dir, options)
  },

  gitScopeSources(): GitScopeSource[] {
    return this._runtime.folderPolicy.gitScopeSources()
  },

  folderDefaultScope(dir: string): { mode: FolderPolicy['mode']; scope: string | null; git: GitScopeOutcome | null } {
    return this._runtime.folderPolicy.folderDefaultScope(dir)
  },

  async serverSessionLines(dir: string, admittedPolicy?: FolderPolicy): Promise<string[]> {
    this.reloadConfigIfChanged()
    const entries = this._readRawStores().filter(isEnterpriseServerEntry)
    if (!entries.length) return []
    const policy = admittedPolicy ?? this.resolveFolderPolicy(dir, { readOnly: true })
    const queued = (await this.listOutbox()).filter(e => e.kind === 'push')
    // A grant may disappear while its save is still queued. Match durable
    // endpoint evidence, not a mutable scopes list. Keep endpoints private.
    const originalTargets = new Map<string, string>()
    if (queued.length) for (const row of await this._loadCached(this.paths.engrams)) {
      const url = (row as any).structured_data?._outbox?.target_url
      if (typeof url === 'string') originalTargets.set(row.id, normalizeEndpointUrl(url))
    }
    return entries.map(entry => {
      const cache = isPlainObject(entry.discovery) ? entry.discovery : {}
      const waiting = queued.filter(e => {
        const current = this._remoteWriteEntry(e.target_scope)?.url
        const target = current ? normalizeEndpointUrl(current) : originalTargets.get(e.id)
        return target === normalizeEndpointUrl(entry.url)
      })
      const action = waiting.find(e => e.state === 'needs_action')
      const dates = waiting.map(e => e.queued_at).filter(d => Number.isFinite(Date.parse(d))).sort()
      const status = (['ok', 'not_synced', 'failed', 'auth_failed', 'degraded'] as const).find(s => s === cache.status) ?? 'never'
      // An agreed explicit/effective scope outranks how individual roots
      // obtained it. Remote-only also keeps its scope above Git defaults.
      const target: ServerSessionState['target'] = policy.scope ? { kind: 'map', scope: policy.scope } : policy.git ?? null
      const targetScope = target?.kind === 'scope' || target?.kind === 'map' ? target.scope : undefined
      const route = targetScope ? resolveScopeTarget(targetScope, this.config.stores ?? []) : undefined
      const writeWarning = route?.kind === 'remote' && route.entry.readonly
        ? `the store for ${targetScope} is read-only`
        : route?.kind === 'conflict' ? `more than one server claims ${targetScope}; choose a single store`
        : route?.kind === 'unauthorized' ? `${targetScope} is not granted to you on this server`
        : route?.kind === 'local' ? `saves for ${targetScope} stay on this laptop; no writable server store is registered`
        : route?.kind === 'remote' && normalizeEndpointUrl(route.entry.url!) !== normalizeEndpointUrl(entry.url)
          ? 'this repository saves to another server' : undefined
      return formatServerSessionLine({
        host: normalizeEndpointUrl(entry.url),
        named: entries.length > 1,
        username: typeof cache.username === 'string' ? cache.username : undefined,
        status,
        target, writeWarning,
        keyExpiresAt: cache.key_expires_at === null || typeof cache.key_expires_at === 'string' ? cache.key_expires_at : undefined,
        ...(waiting.length ? { queued: {
          count: waiting.length, since: dates[0]?.slice(0, 10) ?? 'an unknown date', needsAction: !!action,
          ...(action && action.last_status !== 401 && action.last_status !== 403 ? { reason: 'they will not deliver until someone acts; the OUTBOX lines say what to do' } : {}),
        } } : {}),
      })
    })
  },

  _assertMutableBinding(): void {
    if (this._fixedBinding !== undefined) {
      throw new PlurError(
        'fixed_folder_binding',
        `Cannot mutate folder binding on a fixed view for "${this._fixedBinding.folder}". Call forFolder() for another folder instead.`,
      )
    }
  },

  forFolder(dir: string, policy?: FolderPolicy, options?: { home?: string }): Plur {
    const resolved = policy ?? this.resolveFolderPolicy(dir, { ...options, readOnly: true })
    return this.forFolderPolicy(dir, resolved)
  },

  forFolderPolicy(dir: string | null, policy: FolderPolicy): Plur {
    const binding = this._runtime.folderPolicy.buildBinding(dir ?? '', policy)
    const view = Object.create(this._root) as Plur
    Object.defineProperty(view, '_fixedBinding', {
      value: binding,
      writable: false,
      enumerable: false,
      configurable: false,
    })
    return view
  },

  bindFolder(dir: string, options?: { home?: string }): FolderPolicy {
    this._assertMutableBinding()
    // Binding only looks: it never imports a legacy trust.yaml.
    const policy = this.resolveFolderPolicy(dir, { ...options, readOnly: true })
    this.bindFolderPolicy(dir, policy)
    return policy
  },

  bindFolderPolicy(dir: string, policy: FolderPolicy): void {
    this._assertMutableBinding()
    const binding = this._runtime.folderPolicy.buildBinding(dir, policy)
    this._boundGit = binding.git
    this._boundMode = binding.mode
    this._boundWithheld = binding.withheld
    this._boundFolder = binding.remoteOnly
    this._boundScopeLock = binding.scopeLock
  },

  bindFolderUnresolved(dir: string, why: string): void {
    this._assertMutableBinding()
    const binding = this._runtime.folderPolicy.buildUnresolvedBinding(dir, why)
    this._boundGit = binding.git
    this._boundMode = binding.mode
    this._boundWithheld = binding.withheld
    this._boundFolder = binding.remoteOnly
    this._boundScopeLock = binding.scopeLock
  },

  _remoteOnlyError(refusal: RemoteOnlyRefusal, requested?: string, detail?: string): RemoteOnlyWriteError {
    const ro = this._remoteOnly!
    if (ro.blocked) return new RemoteOnlyWriteError(ro.folder, ro.scope, requested, 'blocked', ro.blocked)
    return new RemoteOnlyWriteError(ro.folder, ro.scope, requested, refusal, detail)
  },

  async _remoteOnlyRefuseLocalRow(id: string, op: string, scope?: string): Promise<void> {
    if (!this._remoteOnly) return
    if (this._remoteOnly.blocked) throw this._remoteOnlyError('local-row')
    // An explicit url-store scope routes to that store, not to a local row
    // that happens to share the id.
    if (scope && this._isRemoteBackedScope(scope)) {
      // Only the folder's team scope or another TEAM scope; a personal url
      // store (`user:`…) is out of reach here.
      if (!this._isDeliverableTeamScope(scope)) {
        throw this._remoteOnlyError(isSharedScope(scope) ? 'local-only-scope' : 'personal-scope', scope)
      }
      // The team store's host can also hold personal rows under the same
      // token: the row the id names there must be in
      // that team scope. A lookup that fails refuses; an absent row is left
      // to the operation, which then finds nothing.
      const target = resolveScopeTarget(scope, this.config.stores ?? [])
      const entry = target.kind === 'remote' ? target.entry : undefined
      if (entry?.url) {
        const driver = this._getRemoteDriver({ url: entry.url, token: entry.token, scope: entry.scope })
        const serverId = this._stripForScope(id, entry.scope)
        // Tri-state: `getById` reads a 503 as null, so the
        // probe decides first. Unknown refuses; absent is left to the
        // operation, which then finds nothing; held must be a team row.
        let ownership: 'owned' | 'absent' | 'unknown' | 'assumed' = 'unknown'
        try {
          ownership = driver.probeById
            ? await driver.probeById(serverId, { signal: AbortSignal.timeout(REMOTE_PROBE_TIMEOUT_MS) })
            : 'assumed'
        } catch { ownership = 'unknown' }
        if (ownership === 'unknown') throw this._remoteOnlyError('local-row', undefined, op)
        if (ownership !== 'absent') {
          let row: Engram | null = null
          try { row = await driver.getById(serverId) } catch { row = null }
          if (!row || !(this._isDeliverableTeamScope(row.scope) && isScopeWithin(row.scope, scope))) {
            throw this._remoteOnlyError('local-row', undefined, op)
          }
        }
      }
      return
    }
    const folder = this._remoteOnly.folder
    const primary = await this._basePrimaryStore.loadCached()
    const hit = primary.find(e => e.id === id)
    if (hit && !isQueuedForFolder(hit, folder)) throw this._remoteOnlyError('local-row', undefined, op)
    // Local secondary file stores are personal too: their rows answer to
    // the bare id and to the store-namespaced id.
    for (const st of this.config.stores ?? []) {
      if (st.url || !st.path) continue
      let rows: Engram[] = []
      try { rows = await new YamlPrimaryStore(st.path).loadCached() } catch { continue }
      if (rows.some(e => e.id === id || namespaceEngramId(e.id, st.scope) === id)) {
        throw this._remoteOnlyError('local-row', undefined, op)
      }
    }
  },

  _remoteOnlyRefuseLocalStore(op: string): void {
    if (this._remoteOnly) throw this._remoteOnlyError('local-store', undefined, op)
  },

  async _remoteOnlyVisible(): Promise<Engram[]> {
    if (this._remoteOnly?.blocked) return []
    // The guarded primary store shows only THIS folder's queued saves.
    const queued = await this._loadCached(this.paths.engrams)
    return [...queued, ...(await this._readCorpus())]
  },

  _queuedStaysRemote(e: Engram): RemoteOnlyWriteError {
    const ob = (e as any).structured_data?._outbox ?? {}
    return new RemoteOnlyWriteError(ob.remote_only_folder ?? 'unknown', ob.target_scope ?? e.scope, undefined, 'queued-stays-remote', e.id)
  },

  remoteOnlyFolder(): RemoteOnlyBinding | null {
    return this._remoteOnly ? { ...this._remoteOnly } : null
  },

  folderScopeLock(): ScopeLock | null {
    return this._scopeLock ? { ...this._scopeLock } : null
  },

  scopeLockProblem(scope: string | undefined): string | null {
    return this._scopeLock ? scopeLockRefusal(this._scopeLock, scope, this.config.stores ?? [])?.message ?? null : null
  },

  async teamScopeProblem(scope: string, alsoKnown: readonly string[] = []): Promise<string | null> {
    // `project:` scopes are shared too, but name a repository, not a team: PLUR keeps them here without a store.
    if (!isSharedScope(scope) || isStorelessScope(scope) || alsoKnown.includes(scope)) return null
    // The save refuses such a scope itself there, and the personal store, scope names included, stays unread.
    if (this._remoteOnly) return null
    this.reloadConfigIfChanged()
    const configured = [...new Set((this.config.stores ?? []).map(s => s.scope).filter(Boolean))]
    if (configured.includes(scope)) return null
    const used = new Set((await this._loadCached(this.paths.engrams)).filter(e => e.status === 'active').map(e => e.scope))
    if (used.has(scope)) return null
    const choices = [...new Set([...configured, ...alsoKnown, ...[...used].filter(s => isSharedScope(s) && !isStorelessScope(s))])].sort()
    return `${escapedPath(scope)} is a team scope that is not set up here, so nothing was saved. ` +
      (choices.length ? `Team scopes that work here: ${choices.map(c => escapedPath(c)).join(', ')}. ` : 'No team scope is set up here. ') +
      'Or leave the scope out to save to the default. To start a new one, the user connects a team store (plur stores add) or saves the first memory in a terminal (plur learn "..." --scope <s>).'
  },

  _scopeLockedContext<T extends LearnContext>(context: T | undefined): T | undefined {
    const lock = this._scopeLock
    if (!lock) return context
    this.reloadConfigIfChanged()
    const refused = scopeLockRefusal(lock, context?.scope, this.config.stores ?? [])
    if (refused) throw refused
    return { ...(context ?? {}), scope: lock.scope } as T
  },

  listFolders(): FolderEntry[] {
    return _loadFolderMap(this.paths.root).folders
  },

  setFolder(folder: string, change: FolderChange, options?: { nonce?: string; session?: string; home?: string; literal?: boolean; refuseCoveringHome?: boolean }): FolderEntry {
    this.reloadConfigIfChanged()
    const stores = this.config.stores ?? []
    const configuredScopes = stores.map(s => s.scope)
    // A remote-only entry's scope must be served by a writable url store.
    // A personal url store (`user:`) never qualifies.
    const remoteScopes = stores.filter(s => !!s.url && s.readonly !== true && this._isDeliverableTeamScope(s.scope)).map(s => s.scope)
    // The stores reach the check so a project scope is judged like write
    // routing judges it: one a server serves needs it configured, one
    // a company server withholds is refused naming the server.
    return _setFolderEntry(this.paths.root, folder, change, { configuredScopes, remoteScopes, stores, gitScopes: loadGitScopeSources(this.paths.root), ...options })
  },

  removeFolder(folder: string, options?: { nonce?: string; session?: string }): boolean {
    return _removeFolderEntry(this.paths.root, folder, undefined, { ...options, gitScopes: loadGitScopeSources(this.paths.root) })
  },

  issueFolderNonce(sessionId: string, folder: string, answer: FolderAnswer, options?: { home?: string; literal?: boolean; bindSession?: boolean }): string {
    return _issueFolderNonce(this.paths.root, sessionId, folder, answer, undefined, options)
  },

  endFolderNonceSession(sessionId: string): void {
    _endFolderNonceSession(this.paths.root, sessionId)
  },

  notNowFolder(folder: string, options: { nonce: string; session?: string }): void {
    _answerFolderNotNow(this.paths.root, folder, options.nonce, { ...(options.session !== undefined ? { session: options.session } : {}) })
  },

  _discoverySkippedForTempRoot(): boolean {
    if (process.env.PLUR_TEST_DISCOVER_IN_TMP === '1') return false
    return this.paths.root.startsWith(tmpdir()) || this.paths.root.startsWith('/tmp/')
  },

  _discoveryCandidates(startDir: string): Array<{ dir: string; typed: string | null; candidate: string; key: string }> {
    const out: Array<{ dir: string; typed: string | null; candidate: string; key: string }> = []
    if (this._discoverySkippedForTempRoot()) return out
    // Canonical paths: the walk sees kernel-canonical cwd spellings while
    // PLUR_PATH / $HOME are taken verbatim, so a raw string compare would miss
    // the primary under a symlinked home. Compare canonical forms; the primary is excluded here
    // and again in addStore.
    const knownPaths = new Set(
      (this.config.stores ?? []).filter(s => s.path !== undefined && !s.url).map(s => canonicalize(s.path!)),
    )
    const primaryStore = canonicalize(this.paths.engrams)
    // The user's main store is never a project store either, whichever store
    // is active: PLUR_PATH may point elsewhere while ~/.plur exists.
    const home = canonicalize(homedir())
    const mainStore = canonicalize(join(homedir(), '.plur', 'engrams.yaml'))

    // The spelling the caller typed for each real folder: an `off` entry may name the alias the user is in, and must still
    // stop discovery there. First typed ancestor wins.
    const typedFor = new Map<string, string>()
    walkUpToCeiling(startDir, t => {
      const real = canonicalize(t)
      if (!typedFor.has(real)) typedFor.set(real, t)
      return undefined
    })

    // The REAL path: through a symlink into a repository's sub-folder,
    // the typed parents are outside the repository. Never enter HOME or above it.
    walkUpToCeiling(startDir, dir => {
      const candidate = join(dir, '.plur', 'engrams.yaml')
      const key = canonicalize(candidate)
      if (key !== primaryStore && key !== mainStore && !knownPaths.has(key) && fs.existsSync(candidate)) {
        const typed = typedFor.get(dir)
        out.push({ dir, typed: typed !== undefined && typed !== dir ? typed : null, candidate, key })
      }
      return undefined
    }, { canonicalize: true, ceiling: home, stopAtGitRoot: true })
    return out
  },

  _startFolderOff(startDir: string): boolean {
    const opts = { root: this.paths.root, readOnly: true }
    return _resolveFolderPolicy(resolve(startDir), opts).mode === 'off' ||
      _resolveFolderPolicy(canonicalize(startDir), opts).mode === 'off'
  },

  autoDiscoverStores(cwd?: string, opts?: { actor?: PinActor }): Array<{ path: string; scope: string }> {
    const discovered: Array<{ path: string; scope: string }> = []
    for (const { path: candidate, scope } of this._decidedProjectStores(cwd)) {
      try {
        this.addStore(candidate, scope, { shared: true, readonly: false, actor: opts?.actor ?? 'agent' })
      } catch (err) {
        if (!(err instanceof PinDeniedError)) throw err
        logger.info(`[plur] Project store not connected: ${candidate}. Under pinning.agents ${this.pinPolicyFor('agent')} only the owner adds a store; `
          + `the owner can connect it in a terminal with: ${plurCommand(['stores', 'add', candidate, { scope }]) ?? 'plur stores add <path> <scope>'}`)
        continue
      }
      discovered.push({ path: candidate, scope })
      logger.info(`Auto-discovered project store: ${candidate} (${scope})`)
    }
    return discovered
  },

  pendingProjectStores(cwd?: string): Array<{ path: string; scope: string }> {
    return this._decidedProjectStores(cwd).map(({ path, scope }) => ({ path, scope }))
  },

  _decidedProjectStores(cwd?: string): Array<{ path: string; scope: string; key: string }> {
    const discovered: Array<{ path: string; scope: string; key: string }> = []
    const seen = new Set<string>()
    const startDir = cwd || process.cwd()
    // Candidates first: with no store file on the walk, the folder map is not
    // read at all (a broken map then warns only where it matters).
    const candidates = this._discoveryCandidates(startDir)
    if (candidates.length === 0 || this._startFolderOff(startDir)) return discovered
    for (const { dir, typed, candidate, key } of candidates) {
      if (seen.has(key)) continue
      // An `off` for either spelling wins.
      if (typed !== null && _resolveFolderPolicy(typed, { root: this.paths.root, readOnly: true }).mode === 'off') continue
      // A store is registered only for a folder the USER decided on itself:
      // an exact folder-map entry. On only
      // through a parent, or through a marker the repository ships, is not
      // enough — the repository's store would otherwise become a shared,
      // writable store read in every folder.
      // readOnly: discovery reads the folder map but never performs the
      // one-time trust.yaml import; that stays with the folder commands and
      // the hooks.
      if (!_hasOwnFolderDecision(dir, { root: this.paths.root, readOnly: true })) continue

      // The scope a `.plur.yaml` names is used only for a folder the user
      // trusted; an untrusted file does not choose where a
      // store's memories are filed.
      let scope = `project:${basename(dir)}`
      try {
        const plurYaml = join(dir, '.plur.yaml')
        // Read-only trust lookup: discovery never
        // performs the one-time trust.yaml import; a legacy grant still counts.
        if (fs.existsSync(plurYaml) && _isTrustedInMap(_loadFolderMap(this.paths.root, true).folders, dir)) {
          const raw = yaml.load(fs.readFileSync(plurYaml, 'utf8')) as any
          if (raw?.scope) scope = raw.scope
        }
      } catch {}

      discovered.push({ path: candidate, scope, key })
      seen.add(key)
    }
    return discovered
  },

  skippedProjectStores(cwd?: string): Array<{ path: string; folder: string }> {
    const out: Array<{ path: string; folder: string }> = []
    // Looking writes nothing: readOnly keeps a legacy
    // trust.yaml in memory instead of importing it into folders.yaml.
    const opts = { root: this.paths.root, readOnly: true }
    const startDir = cwd || process.cwd()
    const candidates = this._discoveryCandidates(startDir)
    if (candidates.length === 0 || this._startFolderOff(startDir)) return out
    for (const { dir, typed, candidate } of candidates) {
      if (typed !== null && _resolveFolderPolicy(typed, opts).mode === 'off') continue
      if (_hasOwnFolderDecision(dir, opts)) continue
      if (_resolveFolderPolicy(dir, opts).mode === 'off') continue
      out.push({ path: candidate, folder: dir })
    }
    return out
  },

  _remoteOnlyWalkAllows(scope: string, requested?: string): boolean {
    const ro = this._remoteOnly
    if (!ro || ro.blocked) return false
    // The scope the caller named, when it is a deliverable team scope (its
    // rows are checked by _remoteOnlyRefuseLocalRow); else the folder's own.
    const allowed = requested && this._isDeliverableTeamScope(requested) ? requested : ro.scope
    if (!allowed || !this._isDeliverableTeamScope(scope)) return false
    if (scope === allowed) return true
    const target = resolveScopeTarget(allowed, this.config.stores ?? [])
    return target.kind === 'remote' && target.entry?.scope === scope
  },

  async _remoteRowOwnedByTeam(driver: RemoteStore, serverId: string): Promise<boolean> {
    try {
      const ownership = driver.probeById
        ? await driver.probeById(serverId, { signal: AbortSignal.timeout(REMOTE_PROBE_TIMEOUT_MS) })
        : 'assumed'
      if (ownership === 'unknown' || ownership === 'absent') return false
      const row = await driver.getById(serverId)
      return !!row && this._isDeliverableTeamScope(row.scope)
    } catch {
      return false
    }
  },

  _isDeliverableTeamScope(scope: string): boolean {
    return this._runtime.folderPolicy.isDeliverableTeamScope(scope, this.config.stores ?? [])
  },

  _remoteOnlyContext<T extends LearnContext>(context: T | undefined): T | undefined {
    const ro = this._remoteOnly
    if (!ro) return context
    this.reloadConfigIfChanged()
    const requested = context?.scope ?? undefined
    const refuse = (why: RemoteOnlyRefusal): never => { throw this._remoteOnlyError(why, requested) }
    // An unreadable map / unresolvable folder writes NOTHING, an explicit team
    // scope included.
    if (ro.blocked) refuse('blocked')
    if (context?.visibility === 'private' || hasRestrictedReaders(context)) refuse('private')
    const target = requested ?? ro.scope
    if (!target) refuse('no-scope')
    // A scope two servers claim is refused by the shared resolver's own error,
    // before any remote-only reason.
    this._refuseScopeConflict(target!)
    if (requested !== undefined && requested !== ro.scope) {
      if (!isSharedScope(requested)) refuse('personal-scope')
      if (!this._isDeliverableTeamScope(requested)) refuse('local-only-scope')
    } else if (!this._isDeliverableTeamScope(target!)) {
      refuse('no-store')
    }
    return { ...(context ?? {}), scope: target! } as T
  },
}
