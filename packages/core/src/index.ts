import { AsyncLocalStorage } from 'node:async_hooks'
import type { AppendLog } from './append-log.js'
import { type BackendSelection } from './backend-selection.js'
import { resolveClock, systemClock, type Clock, type ClockOption } from './clock.js'
import { configFileStamp, type ConfigIssue, type ConfigStatus } from './config.js'
import { getEmbedder, resolveEmbedderName } from './embedders/index.js'
import { extensionsSwitchedOff } from './extensions/loader.js'
import type { HookRunner } from './extensions/runner.js'
import type { ExtensionRegistration, ExtensionsResult, PlurExtension } from './extensions/types.js'
import type { WithheldServers } from './folders.js'
import { type GitScopeOutcome, type OriginRead } from './git-origin.js'
import { logger } from './logger.js'
import type { RemedyHost } from './outbox-health.js'
import { QueuedYamlStore } from './outbox-store.js'
import type { PinActor } from './pin-policy.js'
import { configStoresMethods, type ConfigStoresMethods } from './plur/config-stores.js'
import { consolidationMethods, type ConsolidationMethods } from './plur/consolidation.js'
import { discoveryMethods, type DiscoveryMethods } from './plur/discovery.js'
import { enrichmentMethods, type EnrichmentMethods } from './plur/enrichment.js'
import { extensionMethods, type ExtensionMethods } from './plur/extensions.js'
import { feedbackPinMethods, type FeedbackPinMethods } from './plur/feedback-pin.js'
import { foldersPolicyMethods, type FoldersPolicyMethods } from './plur/folders-policy.js'
import { forgetMatchingMethods, type ForgetMatchingMethods } from './plur/forget-matching.js'
import { forgetRescopeMethods, type ForgetRescopeMethods } from './plur/forget-rescope.js'
import { isPlainObject, sanitizeClientRuntime, type ClientRuntime } from './plur/helpers.js'
import { injectionMethods, type InjectionMethods } from './plur/injection.js'
import { learnDedupMethods, type LearnDedupMethods } from './plur/learn-dedup.js'
import { learnMethods, type LearnMethods } from './plur/learn.js'
import { maintenanceMethods, type MaintenanceMethods } from './plur/maintenance.js'
import { outboxMethods, type OutboxMethods } from './plur/outbox.js'
import { pinningMethods, type PinningMethods } from './plur/pinning.js'
import { provenanceIdentityMethods, type ProvenanceIdentityMethods } from './plur/provenance-identity.js'
import { recallMethods, type RecallMethods } from './plur/recall.js'
import { remoteResultsMethods, type RemoteResultsMethods } from './plur/remote-results.js'
import { routingMethods, type RoutingMethods } from './plur/routing.js'
import { scopeGuardsMethods, type ScopeGuardsMethods } from './plur/scope-guards.js'
import { sessionScopeMethods, type SessionScopeMethods } from './plur/session-scope-methods.js'
import { requesterFromEnv, servingMethods, type ServingMethods } from './plur/serving.js'
import { statusReportMethods, type StatusReportMethods } from './plur/status-report.js'
import { storeIoMethods, type StoreIoMethods } from './plur/store-io.js'
import { targetDispatchMethods, type TargetDispatchMethods } from './plur/target-dispatch.js'
import { tensionsMethods, type TensionsMethods } from './plur/tensions.js'
import { type IndexSyncError } from './plur/types.js'
import { userFactsMethods, type UserFactsMethods } from './plur/user-facts.js'
import { type ProvenanceStore } from './provenance-store.js'
import { isRemoteOnlyQueued } from './remote-only-rows.js'
import { type RemoteOnlyBinding } from './remote-only.js'
import { type HostRecallOutcome } from './remote-recall.js'
import { type RerankerAdapter } from './rerankers/index.js'
import { ServerStoreEntrySchema, type PlurConfig, type StoreEntry } from './schemas/config.js'
import type { Engram } from './schemas/engram.js'
import { readOperatorScope } from './scope-target.js'
import { detectSecrets } from './secrets.js'
import type { Requester } from './serve-rule.js'
import { SessionScopeRegistry } from './session-scopes.js'
import { IndexedStorage } from './storage-indexed.js'
import { PGLiteAdapter } from './storage-pglite.js'
import { detectPlurStorage, type PlurPaths } from './storage.js'
import { withAsyncLock, type AsyncLockOptions } from './store/async-lock.js'
import type { PrimaryStore } from './store/primary-store.js'
import { ReadonlyStoreGuard } from './store/readonly-store-guard.js'
import { QueueHoldStore, RemoteOnlyStoreGuard } from './store/remote-only-store-guard.js'
import { normalizeEndpointUrl, RemoteStore } from './store/remote-store.js'
import type { DegradedReason, LearnContext, LlmFunction } from './types.js'

export * from './public-exports.js'

export class Plur {
  /** Engrams a url store confirmed on write — the only evidence a write left the machine; per object, never persisted. */
  /** @internal */ _remoteDelivered = new WeakSet<object>()
  /** The folder default each routed save was made under. */
  /** @internal */ _savedIn = new WeakMap<object, GitScopeOutcome | undefined>()
  /** Which server holds a returned engram, kept per object, never on the row (row fields are content-scanned). */
  /** @internal */ _heldBy = new WeakMap<object, string>()
  /** Engrams of this process that the server holds for an admin's approval. @internal */
  _heldForReview = new WeakSet<object>()
  /** @internal */ paths: PlurPaths
  /** @internal */ config: PlurConfig
  /** @internal */ indexedStorage: IndexedStorage | null = null
  /**
   * PGLite adapter, chosen via `PLUR_BACKEND=pglite` or automatically for large
   * stores (ADR-0005, `backend-selection.ts`). Mirrors every YAML mutation via
   * syncFromYaml; YAML remains the source of truth.
   */
  /** @internal */ pgliteAdapter: PGLiteAdapter | null = null
  /** @internal */ _pgliteInitPromise: Promise<void> | null = null
  /**
   * In-flight primary-store auto-embed pass, or null. One at a time: a write
   * during a pass sets `_primaryEmbedRerun`, coalescing into one follow-up sweep.
   */
  /** @internal */ _primaryEmbedPass: Promise<void> | null = null
  /** @internal */ _primaryEmbedRerun = false
  /** One-shot latch for the embeddings-disabled notice on the primary-store auto-embed path. */
  /** @internal */ _primaryEmbedDisabledNoticeDone = false
  /** Last background index failure (set by the index chains' .catch, reset per new chain); see lastIndexError()/status(). */
  /** @internal */ _lastIndexError: IndexSyncError | null = null
  /** Constructor-initiated async work — see `ready()`. */
  /** @internal */ _readyPromise: Promise<void> = Promise.resolve()

  /** The primary store as opened; all primary engram state goes through a store, never `loadEngrams`/`saveEngrams` directly. */
  /** @internal */ _basePrimaryStore: PrimaryStore
  /**
   * The primary store every engine path uses. While bound to a remote-only
   * folder it is wrapped in RemoteOnlyStoreGuard (reads and writes see only the
   * folder's queued saves) as a backstop to the method guards.
   */
  /** @internal */ get _primaryStore(): PrimaryStore {
    // Every internal access goes through the queue hold, the write choke point
    // that keeps remote-only queued saves deliverable. While bound, the
    // remote-only guard sits on top, using the locked operation's binding.
    if (!this._holdStore || this._holdStore.inner !== this._basePrimaryStore) {
      this._holdStore = new QueueHoldStore(this._basePrimaryStore, sc => this._isDeliverableTeamScope(sc))
    }
    const ro = this._activeBinding()
    return ro ? new RemoteOnlyStoreGuard(this._holdStore, ro, true, sc => this._isDeliverableTeamScope(sc)) : this._holdStore
  }
  /** @internal */ _holdStore: QueueHoldStore | null = null

  /** The binding a locked store operation captured at its start. */
  /** @internal */ static _lockBinding = new AsyncLocalStorage<{ plur: Plur; binding: RemoteOnlyBinding | null; git?: GitScopeOutcome; mode?: string }>()
  /** @internal */ _activeBinding(): RemoteOnlyBinding | null {
    const ctx = Plur._lockBinding.getStore()
    return ctx && ctx.plur === this ? ctx.binding : this._boundFolder
  }

  /** File-backed secondary stores (config `stores:` and packs), memoised by path; always YAML. */
  /** @internal */ _secondaryStores: Map<string, PrimaryStore> = new Map()
  /** The storage-tier decision (ADR-0005), so `backendSelection()` can report the tier and the reason. */
  /** @internal */ _backendSelection: BackendSelection
  /** engram_id → latest co_injection id (fast path for feedback linking; findLatestInjectionFor covers cross-process). */
  /** @internal */ _lastInjectionByEngram: Map<string, string> = new Map()
  /** Spreading-activation drop counters — accumulated in-memory, reset on process restart. */
  /** @internal */ _spreadDrops = { dropped_unresolvable: 0, dropped_retired: 0 }
  /**
   * Timestamps (ms) of recent LLM failures, newest last. A window, not a counter
   * reset on success: a reset across an `await` would erase other in-flight
   * failures and the breaker would never trip.
   */
  /** @internal */ _llmFailures: number[] = []
  /** @internal */ _llmDisabledUntil: number | null = null
  /** Per-session default write scopes; see `session-scopes.ts`. */
  /** @internal */ _sessionScopes = new SessionScopeRegistry()
  /** Servers registered on this instance whose sign-in answer has not been fetched yet (normalized url). */
  /** @internal */ readonly _signedInServers: Set<string> = new Set()
  /**
   * The operator's default write scope (`PLUR_SCOPE`, #2003), read once here,
   * when the instance starts. Unscoped writes go to it ahead of the session
   * scope and auto-routing; see `_guardSensitiveScope`.
   */
  /** @internal */ readonly _operatorScope: string | null = readOperatorScope()
  /**
   * The calling client for the current request, per instance (#1470). Entered
   * only through the static `Plur.withRuntime`, never a prototype method: every
   * public prototype method captures the folder binding when it is called, and
   * the MCP server opens this scope BEFORE its handler refreshes workspace
   * roots, so a prototype method here would pin the stale binding for every
   * write the handler makes.
   */
  /** @internal */ static _clientRuntime = new AsyncLocalStorage<{ plur: Plur; runtime: ClientRuntime } | undefined>()

  /**
   * Run `fn` with `runtime` recorded as `attribution.runtime` on every engram
   * `plur` writes inside it, including nested and async writes (batches,
   * session-end suggestions, promoted team copies). The name and version are
   * client-controlled, so they are bounded and stripped of control, bidi and
   * zero-width characters first; a value with nothing left records no runtime.
   * An explicit `attribution.runtime` passed to a write wins, cleaned the same way.
   * Captures nothing else: in particular not the folder binding.
   */
  static withRuntime<T>(plur: Plur, runtime: { name?: unknown; version?: unknown } | undefined | null, fn: () => T): T {
    const clean = sanitizeClientRuntime(runtime)
    return Plur._clientRuntime.run(clean ? { plur, runtime: clean } : undefined, fn)
  }

  /** The app this instance belongs to (option `runtime`). */
  /** @internal */ _ownRuntime: ClientRuntime | undefined
  /** @internal */ _warnedRuntime = false

  /** The context with the request's client, else this instance's app, filled in as the runtime, unless the caller named one. */
  /** @internal */ _withRuntimeAttribution(context?: LearnContext): LearnContext | undefined {
    const ctx = Plur._clientRuntime.getStore()
    const runtime = ctx?.plur === this ? ctx.runtime : this._ownRuntime
    if (!runtime || context?.attribution?.runtime) return context
    // Not the caller's words: a client version that reads as a credential must not refuse every save.
    if (detectSecrets(`${runtime.name} ${runtime.version ?? ''}`).length > 0) {
      if (!this._warnedRuntime) logger.warning('[plur] the client name or version this app sends looks like a credential, so memories are saved without it.')
      this._warnedRuntime = true
      return context
    }
    return { ...context, attribution: { ...context?.attribution, runtime: { ...runtime } } }
  }
  /** @internal */ _gitOrigins = new Map<string, { at: number; origin: OriginRead }>()
  /**
   * The extension hook runner, or null when no extension is registered. With
   * null, no operation takes a hook code path: every call site tests this one
   * field and goes on as before.
   */
  /** @internal */ _hooks: HookRunner | null = null
  /** Does this instance load the extensions config.yaml lists? Off for a library or a server. */
  /** @internal */ _configExtensions = false
  /** The records sink a host passed in; absent: files under the PLUR home. */
  /** @internal */ _extensionLog: AppendLog | undefined
  /** The state of config.yaml and the approvals when they last listed no extension. */
  /** @internal */ _noExtensions: string | null = null
  /** The extension whose write through PLUR is in progress, if any. */
  /** @internal */ static _extensionWriter = new AsyncLocalStorage<string>()
  /** Set while the owner's release of a held draft is written: extensions are told, not asked. */
  /** @internal */ static _ownerReview = new AsyncLocalStorage<true>()
  /** The model the host lends extensions (`ctx.llm`). */
  /** @internal */ _extensionLlmFunction: LlmFunction | undefined
  /** What extensions returned for a save, by the memory handed back. */
  /** @internal */ _extensionResults = new WeakMap<object, ExtensionsResult>()
  /**
   * The open session, when the host knows of exactly one. What extensions do
   * in an operation that names no session is counted for this one.
   */
  openSession?: () => string | undefined
  /** Observers that are still running. */
  /** @internal */ _observing = new Set<Promise<void>>()
  /** The runner built from config.yaml, and the state of the files it was built from. */
  /** @internal */ _configHooks: { key: string; runner: Promise<HookRunner | null>; problems: string[] } | null = null
  /**
   * Set when bound to a `remote-only` folder: writes go only to its team scope
   * (or another writable team scope), and recall/inject read only that scope
   * plus installed packs. Null everywhere else.
   */
  /** @internal */ _boundFolder: RemoteOnlyBinding | null = null
  /** @internal */ _boundGit?: GitScopeOutcome
  /** The decision of the folder this instance is bound to; undefined when it is bound to none. */
  /** @internal */ _boundMode?: string
  /** The folder decision in effect for this operation, as {@link _activeBinding} is taken. */
  /** @internal */ _folderMode(): string | undefined {
    const ctx = Plur._lockBinding.getStore()
    return ctx?.plur === this ? ctx.mode : this._boundMode
  }
  /** @internal */ _boundWithheld?: WithheldServers
  /**
   * True when the bound folder sends this server nothing on its own
   * (WithheldServers in folders.ts). `certain`: only when the server's own
   * list says so, not when that list is stale or unreadable.
   */
  _withholdsServer(url: string, opts: { certain?: boolean } = {}): boolean {
    const w = this._boundWithheld
    if (!w || (opts.certain && !w.certain)) return false
    return w.servers === 'all' || w.servers.includes(normalizeEndpointUrl(url))
  }
  /** @internal */ _gitFolderScope(): string | null {
    const ctx = Plur._lockBinding.getStore()
    const git = ctx?.plur === this ? ctx.git : this._boundGit
    return git?.kind === 'scope' ? git.scope
      : git?.kind === 'local' || git?.kind === 'unknown' ? 'local' : null
  }
  /**
   * The binding in effect for THIS operation: the
   * one a public mutator captured when it started, else the current one. A
   * rebind while an operation waits on the network does not change it.
   */
  /** @internal */ get _remoteOnly(): RemoteOnlyBinding | null { return this._activeBinding() }

  /** Run `fn` with the binding captured now, unless an outer operation of this instance already captured one. */
  /** @internal */ _captured<T>(fn: () => T): T {
    const ctx = Plur._lockBinding.getStore()
    if (ctx?.plur === this) return fn()
    return Plur._lockBinding.run({ plur: this, binding: this._boundFolder, git: this._boundGit, mode: this._boundMode }, fn)
  }
  /** Cross-encoder reranker, resolved lazily on first `rerank: true` recall; "off" when PLUR_RERANKER is unset. */
  /** @internal */ _reranker: RerankerAdapter | null = null
  /** Logged once per instance if a reranker's cached self-eval is 'harmful'; advisory only, never auto-disables. */
  /** @internal */ _rerankerEvalAdvisoryDone = false
  /** mtime (ms) of config.yaml at last load — drives reloadConfigIfChanged. */
  /** @internal */ configStamp = ''
  /** Local store entries dropped at load because they name the primary file or a store already registered under another spelling. */
  /** @internal */ _ignoredDuplicates: Array<{ entry: StoreEntry; duplicateOf: string }> = []
  /** @internal */ _warnedDuplicateStores = new Set<string>()
  /** What in config.yaml was not used as written, as of the last load; see {@link configIssues}. */
  /** @internal */ _configIssues: ConfigIssue[] = []
  /** @internal */ _autoMigrate = false
  /** @internal */ _configStatus: ConfigStatus = 'missing'
  /** key\0reason of the config issues already logged by this instance. */
  /** @internal */ _warnedConfigIssues = new Set<string>()
  /** url\0scope of pinned scopes already warned as unlisted by /me. */
  /** @internal */ _warnedPinnedUnlisted = new Set<string>()
  /** Whether constructor-time cwd store discovery is enabled for this instance. */
  /** @internal */ _autoDiscover = true
  /**
   * Read-only instance. Guards three write surfaces: the primary store
   * ({@link ReadonlyStoreGuard}), secondary file stores (wrapped in `_storeAt`),
   * and remote stores (mutators call {@link _assertWritable} before routing).
   */
  /** @internal */ readonly _readonly: boolean = false
  /** Who this instance writes for when a call names no actor. */
  /** @internal */ _defaultActor: PinActor | undefined
  /** @internal */ _defaultRequester: Requester | undefined
  /** Where the user acts on this instance's next steps: next steps are worded for it (#1977). */
  /** @internal */ _remedyHost: RemedyHost = 'terminal'
  /** Unsubscribes this instance from its store's id-rename reports; see `close()`. */
  /** @internal */ _unsubscribeRenames: (() => void) | null = null
  /** The engine's clock (the `now` option); real time unless one was given. */
  /** @internal */ _clock: Clock = systemClock
  /**
   * The engine's current time: what stamps memories and history events, dates
   * new ids, and is "now" for decay and validity windows. Locks, leases,
   * backups, deadlines and caches read the machine's clock instead.
   */
  /** @internal */ _now(): Date { return this._clock() }

  /**
   * Detach this instance from resources it subscribed to on a store it does
   * not own: the id-rename reports of a shared primary store. Does NOT close
   * the store: the caller passed it in and owns its lifecycle. Idempotent.
   */
  close(): void {
    this._unsubscribeRenames?.()
    this._unsubscribeRenames = null
  }

  /**
   * @param options.path  Root directory (defaults to `PLUR_PATH` or `~/.plur`).
   * @param options.store Source of truth for primary engram state (default
   *   `QueuedYamlStore(paths.engrams)`); nothing touches `engrams.yaml` directly.
   * @param options.autoDiscover Run cwd project-store discovery in the
   *   constructor (default true; `PLUR_AUTO_DISCOVER=0` flips it).
   * @param options.cwd Directory discovery walks up from (default cwd).
   * @param options.readonly Every mutation throws {@link ReadonlyStoreError};
   *   reads work, but recall's activation refresh is skipped.
   * @param options.extensions Extensions to run, in the order their hooks
   *   take effect (experimental). The caller has chosen the code, so there is
   *   no approval step. Absent or empty: no hook machinery exists.
   * @param options.now The engine's clock; see the option's own note.
   */
  constructor(options?: {
    path?: string
    store?: PrimaryStore
    autoDiscover?: boolean
    cwd?: string
    readonly?: boolean
    /** Attach a store that satisfies neither half of the implementer contract. */
    allowUnprotectedStore?: boolean
    /** Who this instance writes for when a call names no actor. */
    actor?: PinActor
    /** Who reads through this instance when a call names nobody. */
    requester?: Requester
    /** Where the user acts on this instance's next steps: `terminal` (default) or `claude-desktop`. */
    remedyHost?: RemedyHost
    /** Extensions, each given as itself or with the settings chosen for it. */
    extensions?: ReadonlyArray<PlurExtension | ExtensionRegistration>
    /** Also run the extensions the owner listed in config.yaml and approved. */
    configExtensions?: boolean
    /** Where extensions' records go. Default: files under the PLUR home. */
    extensionRecords?: AppendLog
    /** The model extensions may ask in their jobs and operations (`ctx.llm`). Absent: none. */
    extensionLlm?: LlmFunction
    /** The engine's clock, for tests and replays. */
    now?: ClockOption
    /** Apply pending schema migrations when the instance opens. */
    autoMigrate?: boolean
    /** The app this instance belongs to, recorded as `attribution.runtime` on what it saves. */
    runtime?: { name: string; version?: string }
  }) {
    this._ownRuntime = sanitizeClientRuntime(options?.runtime)
    this._autoMigrate = options?.autoMigrate === true
    this._clock = resolveClock(options?.now)
    this.paths = detectPlurStorage(options?.path)
    this._extensionLog = options?.extensionRecords
    this._extensionLlmFunction = options?.extensionLlm
    if (options?.extensions?.length) {
      if (!extensionsSwitchedOff()) this._hooks = this._createHookRunner(options.extensions)
    } else {
      this._configExtensions = options?.configExtensions === true
    }
    if (options?.remedyHost) this._remedyHost = options.remedyHost
    this._readonly = options?.readonly === true
    this._defaultRequester = options?.requester ?? requesterFromEnv()
    if (options?.actor !== undefined) this.setDefaultActor(options.actor)
    const baseStore = options?.store ?? new QueuedYamlStore(this.paths.engrams)
    if (baseStore instanceof QueuedYamlStore) this._queuedStore = baseStore
    this._basePrimaryStore = this._readonly ? new ReadonlyStoreGuard(baseStore) : baseStore
    // A store that renames a clashing id on write (Postgres `save`) reports the
    // rename here, and it is recorded in THIS instance's history like every
    // other rename — nothing lost or hidden, never log-only. Every instance on
    // a shared store subscribes (a Set on the store side), and `close()`
    // unsubscribes.
    const renameSink = (baseStore as { addRenameListener?: (fn: (r: Array<{ from: string; to: string }>) => void) => () => void }).addRenameListener
    if (typeof renameSink === 'function' && !this._readonly) {
      this._unsubscribeRenames = renameSink.call(baseStore, renames => {
        for (const r of renames) {
          this._appendHistory({
            event: 'engram_rekeyed',
            engram_id: r.to,
            timestamp: this._now().toISOString(),
            data: { from: r.from, to: r.to, store: this._primaryStore.kind, cause: 'store-save' },
            reason: 'duplicate id: a later, different engram in a save batch was given a fresh id',
          })
        }
      })
    }
    if (options?.store) {
      const s = options.store as Partial<PrimaryStore>
      const canWriteRows = typeof s.append === 'function' && typeof s.updateMany === 'function'
      if (!canWriteRows && !s.refusesUnreadable && !options.allowUnprotectedStore) {
        throw new Error(
          `[plur] refusing to attach this primary store: it can neither write single rows ` +
          `(append + updateMany) nor guarantee that a failed read throws rather than returning a ` +
          `short array (refusesUnreadable).\n` +
          `With both absent, every write is a whole-corpus replace derived from a read the engine ` +
          `cannot verify — so a bad read silently becomes permanent data loss, and no guard can ` +
          `catch it.\n` +
          `Fix by implementing append + updateMany (as PostgresAdapter and MemoryPrimaryStore do), ` +
          `or by making load() throw on an unreadable store and setting refusesUnreadable ` +
          `(as YamlPrimaryStore does).\n` +
          `Pass { allowUnprotectedStore: true } only if you accept that this store can lose data.`,
        )
      }
      const hasLoadByIds = typeof s.loadByIds === 'function'
      const hasUpdateMany = typeof s.updateMany === 'function'
      if (hasLoadByIds !== hasUpdateMany) {
        logger.warning(
          `[plur] the supplied primary store implements ${hasLoadByIds ? 'loadByIds' : 'updateMany'} but not `
          + `${hasLoadByIds ? 'updateMany' : 'loadByIds'} — they are used as a pair, so recall falls back to `
          + `whole-corpus reactivation. Implement both to enable targeted reads/writes.`,
        )
      }
      const hasFindByHash = typeof s.findActiveByContentHash === 'function'
      const hasNextId = typeof s.nextEngramId === 'function'
      if (hasFindByHash !== hasNextId) {
        logger.warning(
          `[plur] the supplied primary store implements ${hasFindByHash ? 'findActiveByContentHash' : 'nextEngramId'} `
          + `but not ${hasFindByHash ? 'nextEngramId' : 'findActiveByContentHash'} — learn() needs both to skip the `
          + `whole-corpus load, so it still loads the corpus. Implement both.`,
        )
      } else if (hasFindByHash && !(canWriteRows && hasLoadByIds)) {
        logger.warning(
          `[plur] the supplied primary store implements the learn() derive seams `
          + `(findActiveByContentHash + nextEngramId) but not the targeted-write seams `
          + `(append + updateMany + loadByIds) — learn() still loads the corpus, because a whole-corpus `
          + `save() is the only write available. Implement all five to enable targeted learns.`,
        )
      }
    }
    this.config = this._loadConfig()
    this._autoDiscover = Plur.resolveAutoDiscover(options?.autoDiscover, this._readRawStores().some(
      entry => isPlainObject(entry) && isPlainObject(entry.enterprise) && ServerStoreEntrySchema.safeParse(entry).success,
    ))
    if (this._autoDiscover) this.autoDiscoverStores(options?.cwd)
    if (this.config.stores?.length !== this._loadConfig().stores?.length) {
      this.config = this._loadConfig()
    }
    this.configStamp = configFileStamp(this.paths.config)
    const selection = this._resolveBackend()
    this._backendSelection = selection
    if (selection.tier === 'postgres' && this._primaryStore.kind !== 'postgres') {
      logger.info(
        `[plur] backend=postgres selected (${selection.reason}, ~${selection.engramCount} engrams), `
        + `but this instance was constructed with a ${this._primaryStore.kind} store. Pass `
        + `new Plur({ store: new PostgresAdapter(...) }) to run on the Postgres tier.`,
      )
    } else if (selection.wanted === 'postgres') {
      logger.warning(
        `[plur] ~${selection.engramCount} engrams is past the Postgres threshold, but no connection string is `
        + `configured (postgres.url / PLUR_POSTGRES_URL) — running the SQLite index instead.`,
      )
    }
    const hasPrimaryQueryStore = this._primaryQueryAdapter() !== null
    const indexTier = hasPrimaryQueryStore
      ? 'none'
      : selection.tier === 'postgres' ? 'pglite' : selection.tier
    if (indexTier === 'pglite' && selection.reason !== 'size') {
      logger.warning(
        `[plur] backend=pglite (${selection.reason}). PGLite boots Postgres in WASM per process; ` +
        'it is for pgvector capabilities, not speed. Unset PLUR_BACKEND / backend: to use SQLite.',
      )
    }
    if (indexTier === 'pglite') {
      this.pgliteAdapter = new PGLiteAdapter(this.paths.engrams, this.paths.pglite, {
        vectorDim: getEmbedder(resolveEmbedderName()).dim,
        precision: this.config.vector?.precision,
      })
      this._pgliteInitPromise = this.pgliteAdapter.syncFromYaml().catch((err: unknown) => {
        this._recordIndexError('initial-sync', err)
        logger.warning(`[plur] PGLite initial sync failed: ${(err as Error).message}. Run 'plur sync --full' to rebuild.`)
      })
    } else if (indexTier === 'sqlite' ? this.config.index !== false : this.config.index) {
      this.indexedStorage = new IndexedStorage(this.paths.engrams, this.paths.db, this.config.stores)
    }
    // Per-instance embeddings setting is read via `this._embeddingsDisabled`
    // rather than mutating process-global `setEmbeddingsEnabled`, so one store
    // with `embeddings.enabled: false` never clobbers another `Plur` instance.
    // Clean-up of what interrupted processes left beside the local stores, then
    // a one-time auto-purge of tension false positives left by an older dedup
    // prompt that created conflicts, guarded by a sentinel file. A constructor
    // cannot await, and this must never take the constructor down, so callers
    // that need it finished await `ready()`.
    const startDir = options?.cwd || process.cwd()
    this._readyPromise = this._openingUpkeep(startDir).then(() => this._autoPurgeLegacyTensions(startDir)).catch((err: unknown) => {
      logger.warning(`[plur] legacy tension auto-purge failed: ${(err as Error).message}`)
    })
  }

  get storageRoot(): string {
    return this.paths.root
  }

  /** Whether this instance's config disables embeddings (without affecting other instances). */
  /** @internal */ get _embeddingsDisabled(): boolean {
    return this.config.embeddings?.enabled === false
  }

  /**
   * Per-instance pool of RemoteStore drivers, keyed by url+scope, each with its
   * own TTL cache. `_loadRemoteCached` is a synchronous PEEK that NEVER fires
   * a load: it returns [] until `warmRemoteCaches()` warms the driver.
   */
  /** @internal */ _remoteStores = new Map<string, RemoteStore>()
  /** Ids whose outbox delivery THIS instance is pushing right now; a second pusher skips them. */
  /** @internal */ _outboxInFlight = new Set<string>()
  /** The default store, which keeps the queue in outbox.yaml. Unset for an injected store, which keeps it on its rows. */
  /** @internal */ _queuedStore?: QueuedYamlStore
  /** Write-time reinforcements, keyed by the engram object `learn` returned. */
  /** @internal */ _reinforced = new WeakMap<object, { decision: 'REINFORCE'; existing_id: string; existing_statement: string; swallowed: string }>()

  /** Who this instance writes for when a call names no actor. */
  get defaultActor(): PinActor | undefined { return this._defaultActor }

  /** The extensions of this instance: what they offer, and asking one. */
  get extensions(): { call: Plur['callExtension']; list: Plur['describeExtensions']; doctor: Plur['extensionChecks'] } {
    return { call: (...args) => this.callExtension(...args), list: () => this.describeExtensions(), doctor: () => this.extensionChecks() }
  }

  /** Where the user acts on this instance's next steps: a terminal (default) or the Claude Desktop extension. */
  get remedyHost(): RemedyHost { return this._remedyHost }

  /**
   * Run a read-modify-write under exclusive access to the store that owns `path`.
   * Load → mutate → save is only safe under mutual exclusion, and `save()`
   * replaces the whole corpus, so a lost race deletes committed rows.
   * @see PrimaryStore.withExclusiveAccess
   */
  /** @internal */ async _withStoreLock<T>(path: string, fn: () => Promise<T>, lockOptions?: AsyncLockOptions): Promise<T> {
    // One binding per locked operation, used for every store access inside it,
    // so a mid-operation rebind cannot turn a guarded read into an unguarded
    // write. A nested lock keeps the outer binding.
    const ctx = Plur._lockBinding.getStore()
    if (ctx?.plur === this) return await this._withStoreLockBound(path, fn, lockOptions)
    return await Plur._lockBinding.run({ plur: this, binding: this._boundFolder, git: this._boundGit, mode: this._boundMode }, () => this._withStoreLockBound(path, fn, lockOptions))
  }

  /** @internal */ async _withStoreLockBound<T>(path: string, fn: () => Promise<T>, lockOptions?: AsyncLockOptions): Promise<T> {
    const store = this._storeAt(path)
    const lockKey = store.location ?? path
    const guarded = async (): Promise<T> => {
      this._maybeDailyBackup(path)
      return await fn()
    }
    if (store.withExclusiveAccess) return await store.withExclusiveAccess(guarded)
    return await withAsyncLock(lockKey, guarded, lockOptions)
  }

  /** @internal */ _mintedCache: { day: string; ids: Set<string> } | null = null

  /** The store of record for this instance's own engrams. */
  get primaryStore(): PrimaryStore {
    return this._basePrimaryStore
  }

  /**
   * The `/me` identity each remote token last reported, keyed `normalizedUrl::token`.
   * Filled by every successful `/me`; dropped when a later `/me` fails, so
   * "unknown" — never fetched, offline, token rejected — is the fail-closed state.
   */
  /** @internal */ _meIdentities = new Map<string, { username: string; org_id: string }>()
  /** @internal */ _provenanceStoreInstance?: ProvenanceStore

  /** Fold a personal `user:` scope to its configured store's scope before async/batch hash dedup runs. */
  /** @internal */ _canonicalLearnContext<C extends { scope?: string } | undefined>(context: C): C {
    if (!context?.scope) return context
    const scope = this._canonicalPersonalScope(context.scope)
    return scope === context.scope ? context : { ...context, scope } as C
  }

  /** Last per-host recall outcomes (in-process), keyed by normalized URL. */
  /** @internal */ _lastRemoteOutcomes = new Map<string, { outcome: HostRecallOutcome; observed_at: number }>()
  /** Token of each claim this instance holds, so a release removes only its own. */
  /** @internal */ _outboxClaimTokens = new Map<string, string>()
  /** Background embedding-cache fills this instance started (0 or 1). */
  /** @internal */ _embeddingFillStarts = 0
  /** @internal */ _embeddingFillChecking = false

  /** Why a hybrid recall or injection answered without its semantic leg. */
  /** @internal */ static readonly DEGRADED_MESSAGES: Record<DegradedReason, string> = {
    embedding_model_missing: 'the embedding model is not downloaded yet — keyword results only. Run `plur doctor` once to download it (~133 MB).',
    semantic_deadline: 'semantic search did not finish within the recall deadline — keyword results only',
    reranker_deadline: 'the reranker did not finish within the recall deadline — results are in fusion order',
    store_embeddings_incomplete: 'the store has not stored a vector for every memory yet — meaning search ran in process over all candidates (complete, slower); the backfill has been started',
  }

  /** How long past the deadline to wait for a remote leg that is already settling. */
  /** @internal */ static readonly REMOTE_SETTLE_GRACE_MS = 100
  /** One operator log line per process for a degraded injectHybrid. */
  /** @internal */ static _injectDegradedLogged = false

  /** Resolve whether constructor-time discovery should run. */
  static resolveAutoDiscover(explicit?: boolean, enterprise = false): boolean {
    if (explicit !== undefined) return explicit
    const env = process.env.PLUR_AUTO_DISCOVER
    if (env === '0' || env === 'false') return false
    if (env === '1' || env === 'true') return true
    return !enterprise
  }

  /** A queued save made in a remote-only folder (bound or not, it stays remote-bound). */
  /** @internal */ static _isRemoteOnlyQueued(e: Engram | undefined): boolean {
    return isRemoteOnlyQueued(e)
  }
}

export interface Plur extends StoreIoMethods, RoutingMethods, TargetDispatchMethods, ProvenanceIdentityMethods, LearnDedupMethods, ScopeGuardsMethods, LearnMethods, RecallMethods, OutboxMethods, RemoteResultsMethods, InjectionMethods, FeedbackPinMethods, ForgetRescopeMethods, MaintenanceMethods, StatusReportMethods, TensionsMethods, ConfigStoresMethods, FoldersPolicyMethods, DiscoveryMethods, SessionScopeMethods, ConsolidationMethods, PinningMethods, EnrichmentMethods, ExtensionMethods, ServingMethods, ForgetMatchingMethods, UserFactsMethods {}

for (const methods of [storeIoMethods, routingMethods, targetDispatchMethods, provenanceIdentityMethods, learnDedupMethods, scopeGuardsMethods, learnMethods, recallMethods, outboxMethods, remoteResultsMethods, injectionMethods, feedbackPinMethods, forgetRescopeMethods, maintenanceMethods, statusReportMethods, tensionsMethods, configStoresMethods, foldersPolicyMethods, discoveryMethods, sessionScopeMethods, consolidationMethods, pinningMethods, enrichmentMethods, extensionMethods, servingMethods, forgetMatchingMethods, userFactsMethods]) {
  for (const [name, fn] of Object.entries(methods)) {
    Object.defineProperty(Plur.prototype, name, { value: fn, writable: true, enumerable: false, configurable: true })
  }
}

// One folder binding per public call. Every public method of Plur, sync or
// async, runs its ORIGINAL body inside the captured binding context, which
// records the remote-only binding in effect when the call starts and keeps it
// until the call settles (including any promise it returns). A rebind of the
// same instance while a call waits cannot change what it reads, refuses or
// queues. The wrapper never calls the public name again, so a spy on a method
// counts each call once. A call made inside another one of the same instance
// keeps the outer call's binding. Each wrapper carries BINDING_CAPTURED, which
// a test checks on every public method.
export const BINDING_CAPTURED: unique symbol = Symbol('plur.bindingCaptured')
for (const name of Object.getOwnPropertyNames(Plur.prototype)) {
  if (name === 'constructor' || name.startsWith('_')) continue
  const d = Object.getOwnPropertyDescriptor(Plur.prototype, name)
  if (!d || typeof d.value !== 'function') continue
  const original = d.value as (...args: unknown[]) => unknown
  // The capture itself is inline (no method of the instance is called), so a
  // call is exactly one call on the instance: the folder-off test counts them.
  const als = (Plur as unknown as { _lockBinding: AsyncLocalStorage<{ plur: Plur; binding: RemoteOnlyBinding | null; git?: GitScopeOutcome; mode?: string }> })._lockBinding
  const wrapped = function (this: Plur, ...args: unknown[]) {
    const ctx = als.getStore()
    if (ctx?.plur === this) return original.apply(this, args)
    return als.run({ plur: this, binding: (this as unknown as { _boundFolder: RemoteOnlyBinding | null })._boundFolder, git: (this as unknown as { _boundGit?: GitScopeOutcome })._boundGit, mode: (this as unknown as { _boundMode?: string })._boundMode }, () => original.apply(this, args))
  }
  Object.defineProperty(wrapped, BINDING_CAPTURED, { value: true })
  Object.defineProperty(Plur.prototype, name, { ...d, value: wrapped })
}
