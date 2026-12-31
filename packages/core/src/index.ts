import { AsyncLocalStorage } from 'node:async_hooks'
import type { AppendLog } from './append-log.js'
import { type BackendSelection } from './backend-selection.js'
import { resolveClock, type Clock, type ClockOption } from './clock.js'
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
import {
  clientRuntimeAls,
  DEGRADED_MESSAGES,
  extensionWriterAls,
  injectDegradedState,
  ownerReviewAls,
  REMOTE_SETTLE_GRACE_MS,
} from './plur/runtime-state.js'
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
import { EngineRuntime } from './runtime.js'
import { ServerStoreEntrySchema, type PlurConfig, type StoreEntry } from './schemas/config.js'
import type { Engram } from './schemas/engram.js'
import { detectSecrets } from './secrets.js'
import type { ScopeLock } from './scope-lock.js'
import type { Requester } from './serve-rule.js'
import type { FolderBinding } from './services/folder-policy.js'
import { SessionScopeRegistry } from './session-scopes.js'
import { IndexedStorage } from './storage-indexed.js'
import { PGLiteAdapter } from './storage-pglite.js'
import { detectPlurStorage, type PlurPaths } from './storage.js'
import { type AsyncLockOptions } from './store/async-lock.js'
import type { PrimaryStore } from './store/primary-store.js'
import { ReadonlyStoreGuard } from './store/readonly-store-guard.js'
import { QueueHoldStore, RemoteOnlyStoreGuard } from './store/remote-only-store-guard.js'
import { type RemoteStore } from './store/remote-store.js'
import type { DegradedReason, LearnContext, LlmFunction } from './types.js'

export * from './public-exports.js'

type LockBindingContext = {
  plur: Plur
  binding: RemoteOnlyBinding | null
  git?: GitScopeOutcome
  mode?: string
  withheld?: WithheldServers
  scopeLock?: ScopeLock
}

export class Plur {
  /** Shared per-engine runtime state, caches, locks, and internal services. */
  readonly _runtime: EngineRuntime
  /** Root Plur instance that owns `_runtime`; equals `this` on root instances. */
  /** @internal */ readonly _root: Plur
  /** Immutable folder binding carried by scoped `forFolder(...)` views; undefined on root instances. */
  /** @internal */ readonly _fixedBinding?: FolderBinding

  /** @internal */ _boundFolder: RemoteOnlyBinding | null = null
  /** @internal */ _boundGit?: GitScopeOutcome
  /** @internal */ _boundMode?: string
  /** @internal */ _boundWithheld?: WithheldServers
  /** @internal */ _boundScopeLock?: ScopeLock

  /**
   * The open session, when the host knows of exactly one. What extensions do
   * in an operation that names no session is counted for this one.
   */
  openSession?: () => string | undefined

  /** The binding a locked store operation captured at its start. */
  /** @internal */ static _lockBinding = new AsyncLocalStorage<LockBindingContext>()

  /**
   * The calling client for the current request, per instance (#1470). Entered
   * only through the static `Plur.withRuntime`, never a prototype method: every
   * public prototype method captures the folder binding when it is called, and
   * the MCP server opens this scope BEFORE its handler refreshes workspace
   * roots, so a prototype method here would pin the stale binding for every
   * write the handler makes.
   */
  /** @internal */ static _clientRuntime = clientRuntimeAls

  /** The extension whose write through PLUR is in progress, if any. */
  /** @internal */ static _extensionWriter = extensionWriterAls
  /** Set while the owner's release of a held draft is written: extensions are told, not asked. */
  /** @internal */ static _ownerReview = ownerReviewAls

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

  /** @internal */ get _remoteDelivered(): WeakSet<object> { return this._runtime.remoteDelivered }
  /** @internal */ get _savedIn(): WeakMap<object, GitScopeOutcome | undefined> { return this._runtime.savedIn }
  /** @internal */ get _heldBy(): WeakMap<object, string> { return this._runtime.heldBy }
  /** @internal */ get _heldForReview(): WeakSet<object> { return this._runtime.heldForReview }
  /** @internal */ get _reinforced(): WeakMap<object, { decision: 'REINFORCE'; existing_id: string; existing_statement: string; swallowed: string }> { return this._runtime.reinforced }

  /** @internal */ get paths(): PlurPaths { return this._runtime.paths }
  /** @internal */ get config(): PlurConfig { return this._runtime.config }
  /** @internal */ set config(value: PlurConfig) { this._runtime.config = value }
  /** @internal */ get configStamp(): string { return this._runtime.configStamp }
  /** @internal */ set configStamp(value: string) { this._runtime.configStamp = value }
  /** @internal */ get indexedStorage(): IndexedStorage | null { return this._runtime.indexedStorage }
  /** @internal */ set indexedStorage(value: IndexedStorage | null) { this._runtime.indexedStorage = value }
  /** @internal */ get pgliteAdapter(): PGLiteAdapter | null { return this._runtime.pgliteAdapter }
  /** @internal */ set pgliteAdapter(value: PGLiteAdapter | null) { this._runtime.pgliteAdapter = value }
  /** @internal */ get _pgliteInitPromise(): Promise<void> | null { return this._runtime.pgliteInitPromise }
  /** @internal */ set _pgliteInitPromise(value: Promise<void> | null) { this._runtime.pgliteInitPromise = value }
  /** @internal */ get _primaryEmbedPass(): Promise<void> | null { return this._runtime.primaryEmbedPass }
  /** @internal */ set _primaryEmbedPass(value: Promise<void> | null) { this._runtime.primaryEmbedPass = value }
  /** @internal */ get _primaryEmbedRerun(): boolean { return this._runtime.primaryEmbedRerun }
  /** @internal */ set _primaryEmbedRerun(value: boolean) { this._runtime.primaryEmbedRerun = value }
  /** @internal */ get _primaryEmbedDisabledNoticeDone(): boolean { return this._runtime.primaryEmbedDisabledNoticeDone }
  /** @internal */ set _primaryEmbedDisabledNoticeDone(value: boolean) { this._runtime.primaryEmbedDisabledNoticeDone = value }
  /** @internal */ get _lastIndexError(): IndexSyncError | null { return this._runtime.lastIndexError }
  /** @internal */ set _lastIndexError(value: IndexSyncError | null) { this._runtime.lastIndexError = value }
  /** @internal */ get _readyPromise(): Promise<void> { return this._runtime.readyPromise }
  /** @internal */ set _readyPromise(value: Promise<void>) { this._runtime.readyPromise = value }

  /** @internal */ get _basePrimaryStore(): PrimaryStore { return this._runtime.basePrimaryStore }
  /** @internal */ set _basePrimaryStore(value: PrimaryStore) { this._runtime.basePrimaryStore = value }
  /** @internal */ get _holdStore(): QueueHoldStore | null { return this._runtime.holdStore }
  /** @internal */ set _holdStore(value: QueueHoldStore | null) { this._runtime.holdStore = value }
  /** @internal */ get _queuedStore(): QueuedYamlStore | undefined { return this._runtime.queuedStore }
  /** @internal */ set _queuedStore(value: QueuedYamlStore | undefined) { this._runtime.queuedStore = value }
  /** @internal */ get _secondaryStores(): Map<string, PrimaryStore> { return this._runtime.secondaryStores }
  /** @internal */ get _backendSelection(): BackendSelection { return this._runtime.backendSelection }
  /** @internal */ set _backendSelection(value: BackendSelection) { this._runtime.backendSelection = value }
  /** @internal */ get _lastInjectionByEngram(): Map<string, string> { return this._runtime.lastInjectionByEngram }
  /** @internal */ get _spreadDrops(): { dropped_unresolvable: number; dropped_retired: number } { return this._runtime.spreadDrops }
  /** @internal */ get _llmFailures(): number[] { return this._runtime.llmFailures }
  /** @internal */ set _llmFailures(value: number[]) { this._runtime.llmFailures = value }
  /** @internal */ get _llmDisabledUntil(): number | null { return this._runtime.llmDisabledUntil }
  /** @internal */ set _llmDisabledUntil(value: number | null) { this._runtime.llmDisabledUntil = value }
  /** @internal */ get _sessionScopes(): SessionScopeRegistry { return this._runtime.sessionScopes }
  /** @internal */ get _signedInServers(): Set<string> { return this._runtime.signedInServers }
  /** @internal */ get _operatorScope(): string | null { return this._runtime.operatorScope }
  /** @internal */ get _ownRuntime(): ClientRuntime | undefined { return this._runtime.ownRuntime }
  /** @internal */ set _ownRuntime(value: ClientRuntime | undefined) { this._runtime.ownRuntime = value }
  /** @internal */ get _warnedRuntime(): boolean { return this._runtime.warnedRuntime }
  /** @internal */ set _warnedRuntime(value: boolean) { this._runtime.warnedRuntime = value }
  /** @internal */ get _gitOrigins(): Map<string, { at: number; origin: OriginRead }> { return this._runtime.folderPolicy.gitOrigins }

  /** @internal */ get _hooks(): HookRunner | null { return this._runtime.extensions.hooks }
  /** @internal */ set _hooks(value: HookRunner | null) { this._runtime.extensions.hooks = value }
  /** @internal */ get _configExtensions(): boolean { return this._runtime.extensions.configExtensions }
  /** @internal */ set _configExtensions(value: boolean) { this._runtime.extensions.configExtensions = value }
  /** @internal */ get _extensionLog(): AppendLog | undefined { return this._runtime.extensions.extensionLog }
  /** @internal */ set _extensionLog(value: AppendLog | undefined) { this._runtime.extensions.extensionLog = value }
  /** @internal */ get _noExtensions(): string | null { return this._runtime.extensions.noExtensions }
  /** @internal */ set _noExtensions(value: string | null) { this._runtime.extensions.noExtensions = value }
  /** @internal */ get _extensionLlmFunction(): LlmFunction | undefined { return this._runtime.extensions.extensionLlmFunction }
  /** @internal */ set _extensionLlmFunction(value: LlmFunction | undefined) { this._runtime.extensions.extensionLlmFunction = value }
  /** @internal */ get _extensionResults(): WeakMap<object, ExtensionsResult> { return this._runtime.extensions.extensionResults }
  /** @internal */ get _observing(): Set<Promise<void>> { return this._runtime.extensions.observing }
  /** @internal */ get _configHooks(): { key: string; runner: Promise<HookRunner | null>; problems: string[] } | null { return this._runtime.extensions.configHooks }
  /** @internal */ set _configHooks(value: { key: string; runner: Promise<HookRunner | null>; problems: string[] } | null) { this._runtime.extensions.configHooks = value }

  /** @internal */ get _reranker(): RerankerAdapter | null { return this._runtime.reranker }
  /** @internal */ set _reranker(value: RerankerAdapter | null) { this._runtime.reranker = value }
  /** @internal */ get _rerankerEvalAdvisoryDone(): boolean { return this._runtime.rerankerEvalAdvisoryDone }
  /** @internal */ set _rerankerEvalAdvisoryDone(value: boolean) { this._runtime.rerankerEvalAdvisoryDone = value }
  /** @internal */ get _ignoredDuplicates(): Array<{ entry: StoreEntry; duplicateOf: string }> { return this._runtime.ignoredDuplicates }
  /** @internal */ set _ignoredDuplicates(value: Array<{ entry: StoreEntry; duplicateOf: string }>) { this._runtime.ignoredDuplicates = value }
  /** @internal */ get _warnedDuplicateStores(): Set<string> { return this._runtime.warnedDuplicateStores }
  /** @internal */ get _configIssues(): ConfigIssue[] { return this._runtime.configIssues }
  /** @internal */ set _configIssues(value: ConfigIssue[]) { this._runtime.configIssues = value }
  /** @internal */ get _autoMigrate(): boolean { return this._runtime.autoMigrate }
  /** @internal */ set _autoMigrate(value: boolean) { this._runtime.autoMigrate = value }
  /** @internal */ get _configStatus(): ConfigStatus { return this._runtime.configStatus }
  /** @internal */ set _configStatus(value: ConfigStatus) { this._runtime.configStatus = value }
  /** @internal */ get _warnedConfigIssues(): Set<string> { return this._runtime.warnedConfigIssues }
  /** @internal */ get _warnedPinnedUnlisted(): Set<string> { return this._runtime.warnedPinnedUnlisted }
  /** @internal */ get _autoDiscover(): boolean { return this._runtime.autoDiscover }
  /** @internal */ set _autoDiscover(value: boolean) { this._runtime.autoDiscover = value }
  /** @internal */ get _readonly(): boolean { return this._runtime.readonly }
  /** @internal */ get _defaultActor(): PinActor | undefined { return this._runtime.defaultActor }
  /** @internal */ set _defaultActor(value: PinActor | undefined) { this._runtime.defaultActor = value }
  /** @internal */ get _defaultRequester(): Requester | undefined { return this._runtime.defaultRequester }
  /** @internal */ set _defaultRequester(value: Requester | undefined) { this._runtime.defaultRequester = value }
  /** @internal */ get _remedyHost(): RemedyHost { return this._runtime.remedyHost }
  /** @internal */ set _remedyHost(value: RemedyHost) { this._runtime.remedyHost = value }
  /** @internal */ get _unsubscribeRenames(): (() => void) | null { return this._runtime.unsubscribeRenames }
  /** @internal */ set _unsubscribeRenames(value: (() => void) | null) { this._runtime.unsubscribeRenames = value }
  /** @internal */ get _clock(): Clock { return this._runtime.clock }
  /** @internal */ get _remoteStores(): Map<string, RemoteStore> { return this._runtime.storeRouter.remoteStores }
  /** @internal */ get _outboxInFlight(): Set<string> { return this._runtime.outboxInFlight }
  /** @internal */ get _mintedCache(): { day: string; ids: Set<string> } | null { return this._runtime.mintedCache }
  /** @internal */ set _mintedCache(value: { day: string; ids: Set<string> } | null) { this._runtime.mintedCache = value }
  /** @internal */ get _meIdentities(): Map<string, { username: string; org_id: string }> { return this._runtime.storeRouter.meIdentities }
  /** @internal */ get _provenanceStoreInstance(): ProvenanceStore | undefined { return this._runtime.provenanceStoreInstance }
  /** @internal */ set _provenanceStoreInstance(value: ProvenanceStore | undefined) { this._runtime.provenanceStoreInstance = value }
  /** @internal */ get _lastRemoteOutcomes(): Map<string, { outcome: HostRecallOutcome; observed_at: number }> { return this._runtime.storeRouter.lastRemoteOutcomes }
  /** @internal */ get _outboxClaimTokens(): Map<string, string> { return this._runtime.outboxClaimTokens }
  /** @internal */ get _embeddingFillStarts(): number { return this._runtime.embeddingFillStarts }
  /** @internal */ set _embeddingFillStarts(value: number) { this._runtime.embeddingFillStarts = value }
  /** @internal */ get _embeddingFillChecking(): boolean { return this._runtime.embeddingFillChecking }
  /** @internal */ set _embeddingFillChecking(value: boolean) { this._runtime.embeddingFillChecking = value }

  /** @internal */ get _primaryStore(): PrimaryStore {
    if (!this._holdStore || this._holdStore.inner !== this._basePrimaryStore) {
      this._holdStore = new QueueHoldStore(this._basePrimaryStore, sc => this._root._isDeliverableTeamScope(sc))
    }
    const ro = this._activeBinding()
    return ro ? new RemoteOnlyStoreGuard(this._holdStore, ro, true, sc => this._isDeliverableTeamScope(sc)) : this._holdStore
  }

  /** Immutable folder binding for a `forFolder(...)` view, or null on a root instance. */
  get folderBinding(): FolderBinding | null {
    return this._fixedBinding ?? null
  }

  /** @internal */ _activeBinding(): RemoteOnlyBinding | null {
    if (this._fixedBinding !== undefined) return this._fixedBinding.remoteOnly
    const ctx = Plur._lockBinding.getStore()
    return ctx && ctx.plur === this ? ctx.binding : this._boundFolder
  }

  /** @internal */ _folderMode(): string | undefined {
    if (this._fixedBinding !== undefined) return this._fixedBinding.mode
    const ctx = Plur._lockBinding.getStore()
    return ctx?.plur === this ? ctx.mode : this._boundMode
  }

  /** @internal */ _activeGitScope(): GitScopeOutcome | undefined {
    if (this._fixedBinding !== undefined) return this._fixedBinding.git
    const ctx = Plur._lockBinding.getStore()
    return ctx?.plur === this ? ctx.git : this._boundGit
  }

  _withholdsServer(url: string, opts: { certain?: boolean } = {}): boolean {
    const withheld = this._fixedBinding !== undefined
      ? this._fixedBinding.withheld
      : (() => {
          const ctx = Plur._lockBinding.getStore()
          return ctx?.plur === this ? ctx.withheld : this._boundWithheld
        })()
    return this._runtime.folderPolicy.withholdsServer(withheld, url, opts)
  }

  /** @internal */ _gitFolderScope(): string | null {
    return this._runtime.folderPolicy.gitFolderScope(this._activeGitScope())
  }

  /** The folder's scope lock in effect, or undefined. */
  /** @internal */ get _scopeLock(): ScopeLock | undefined {
    if (this._fixedBinding !== undefined) return this._fixedBinding.scopeLock
    const ctx = Plur._lockBinding.getStore()
    return ctx?.plur === this ? ctx.scopeLock : this._boundScopeLock
  }

  /** @internal */ get _remoteOnly(): RemoteOnlyBinding | null { return this._activeBinding() }

  /** Run `fn` with the binding captured now, unless an outer operation of this instance already captured one. */
  /** @internal */ _captured<T>(fn: () => T): T {
    if (this._fixedBinding !== undefined) {
      return Plur._lockBinding.run({
        plur: this._root,
        binding: this._fixedBinding.remoteOnly,
        git: this._fixedBinding.git,
        mode: this._fixedBinding.mode,
        withheld: this._fixedBinding.withheld,
        scopeLock: this._fixedBinding.scopeLock,
      }, fn)
    }
    const ctx = Plur._lockBinding.getStore()
    if (ctx?.plur === this) return fn()
    return Plur._lockBinding.run({
      plur: this,
      binding: this._boundFolder,
      git: this._boundGit,
      mode: this._boundMode,
      withheld: this._boundWithheld,
      scopeLock: this._boundScopeLock,
    }, fn)
  }

  /** The context with the request's client, else this instance's app, filled in as the runtime, unless the caller named one. */
  /** @internal */ _withRuntimeAttribution(context?: LearnContext): LearnContext | undefined {
    const ctx = Plur._clientRuntime.getStore()
    const runtime = ctx?.plur._runtime === this._runtime ? ctx.runtime : this._ownRuntime
    if (!runtime || context?.attribution?.runtime) return context
    // Not the caller's words: a client version that reads as a credential must not refuse every save.
    if (detectSecrets(`${runtime.name} ${runtime.version ?? ''}`).length > 0) {
      if (!this._warnedRuntime) logger.warning('[plur] the client name or version this app sends looks like a credential, so memories are saved without it.')
      this._warnedRuntime = true
      return context
    }
    return { ...context, attribution: { ...context?.attribution, runtime: { ...runtime } } }
  }

  /** @internal */ _now(): Date { return this._runtime.now() }

  /**
   * Detach this instance from resources it subscribed to on a store it does
   * not own: the id-rename reports of a shared primary store. Does NOT close
   * the store: the caller passed it in and owns its lifecycle. Idempotent.
   */
  close(): void {
    if (this._fixedBinding !== undefined) return
    this._runtime.close()
  }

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
    this._root = this
    const paths = detectPlurStorage(options?.path)
    const isReadonly = options?.readonly === true
    const baseStore = options?.store ?? new QueuedYamlStore(paths.engrams)
    const guardedBaseStore = isReadonly ? new ReadonlyStoreGuard(baseStore) : baseStore
    this._runtime = new EngineRuntime({
      paths,
      basePrimaryStore: guardedBaseStore,
      readonly: isReadonly,
      clock: resolveClock(options?.now),
    })
    if (baseStore instanceof QueuedYamlStore) this._queuedStore = baseStore
    this._ownRuntime = sanitizeClientRuntime(options?.runtime)
    this._autoMigrate = options?.autoMigrate === true
    this._extensionLog = options?.extensionRecords
    this._extensionLlmFunction = options?.extensionLlm
    if (options?.extensions?.length) {
      if (!extensionsSwitchedOff()) this._hooks = this._createHookRunner(options.extensions)
    } else {
      this._configExtensions = options?.configExtensions === true
    }
    if (options?.remedyHost) this._remedyHost = options.remedyHost
    this._defaultRequester = options?.requester ?? requesterFromEnv()
    if (options?.actor !== undefined) this.setDefaultActor(options.actor)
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
          `Fix by implementing append + updateMany (as MemoryPrimaryStore does), ` +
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
        + `your Postgres PrimaryStore via new Plur({ store }) (checked with @plur-ai/core/testing).`,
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

  /** @internal */ get _embeddingsDisabled(): boolean {
    return this._runtime.embeddingsDisabled
  }

  /** Who this instance writes for when a call names no actor. */
  get defaultActor(): PinActor | undefined { return this._defaultActor }

  /** The extensions of this instance: what they offer, and asking one. */
  get extensions(): { call: Plur['callExtension']; list: Plur['describeExtensions']; doctor: Plur['extensionChecks'] } {
    return { call: (...args) => this.callExtension(...args), list: () => this.describeExtensions(), doctor: () => this.extensionChecks() }
  }

  /** Where the user acts on this instance's next steps: a terminal (default) or the Claude Desktop extension. */
  get remedyHost(): RemedyHost { return this._remedyHost }

  /** @internal */ async _withStoreLock<T>(path: string, fn: () => Promise<T>, lockOptions?: AsyncLockOptions): Promise<T> {
    if (this._fixedBinding !== undefined) {
      return await Plur._lockBinding.run({
        plur: this._root,
        binding: this._fixedBinding.remoteOnly,
        git: this._fixedBinding.git,
        mode: this._fixedBinding.mode,
        withheld: this._fixedBinding.withheld,
        scopeLock: this._fixedBinding.scopeLock,
      }, () => this._withStoreLockBound(path, fn, lockOptions))
    }
    const ctx = Plur._lockBinding.getStore()
    if (ctx?.plur === this) return await this._withStoreLockBound(path, fn, lockOptions)
    return await Plur._lockBinding.run({
      plur: this,
      binding: this._boundFolder,
      git: this._boundGit,
      mode: this._boundMode,
      withheld: this._boundWithheld,
      scopeLock: this._boundScopeLock,
    }, () => this._withStoreLockBound(path, fn, lockOptions))
  }

  /** @internal */ async _withStoreLockBound<T>(path: string, fn: () => Promise<T>, lockOptions?: AsyncLockOptions): Promise<T> {
    const store = this._storeAt(path)
    return await this._runtime.withStoreLock(store, path, fn, () => this._maybeDailyBackup(path), lockOptions)
  }

  /** The store of record for this instance's own engrams. */
  get primaryStore(): PrimaryStore {
    return this._basePrimaryStore
  }

  /** Fold a personal `user:` scope to its configured store's scope before async/batch hash dedup runs. */
  /** @internal */ _canonicalLearnContext<C extends { scope?: string } | undefined>(context: C): C {
    if (!context?.scope) return context
    const scope = this._canonicalPersonalScope(context.scope)
    return scope === context.scope ? context : { ...context, scope } as C
  }

  /** Why a hybrid recall or injection answered without its semantic leg. */
  /** @internal */ static readonly DEGRADED_MESSAGES: Record<DegradedReason, string> = DEGRADED_MESSAGES

  /** How long past the deadline to wait for a remote leg that is already settling. */
  /** @internal */ static readonly REMOTE_SETTLE_GRACE_MS = REMOTE_SETTLE_GRACE_MS
  /** One operator log line per process for a degraded injectHybrid. */
  /** @internal */ static get _injectDegradedLogged(): boolean { return injectDegradedState.logged }
  /** @internal */ static set _injectDegradedLogged(value: boolean) { injectDegradedState.logged = value }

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
  const als = (Plur as unknown as { _lockBinding: AsyncLocalStorage<LockBindingContext> })._lockBinding
  const wrapped = function (this: Plur, ...args: unknown[]) {
    const fixed = (this as unknown as { _fixedBinding?: FolderBinding })._fixedBinding
    if (fixed !== undefined) {
      const root = (this as unknown as { _root: Plur })._root
      return als.run(
        { plur: root, binding: fixed.remoteOnly, git: fixed.git, mode: fixed.mode, withheld: fixed.withheld, scopeLock: fixed.scopeLock },
        () => original.apply(this, args),
      )
    }
    const ctx = als.getStore()
    if (ctx?.plur === this) return original.apply(this, args)
    return als.run(
      {
        plur: this,
        binding: (this as unknown as { _boundFolder: RemoteOnlyBinding | null })._boundFolder,
        git: (this as unknown as { _boundGit?: GitScopeOutcome })._boundGit,
        mode: (this as unknown as { _boundMode?: string })._boundMode,
        withheld: (this as unknown as { _boundWithheld?: WithheldServers })._boundWithheld,
        scopeLock: (this as unknown as { _boundScopeLock?: ScopeLock })._boundScopeLock,
      },
      () => original.apply(this, args),
    )
  }
  Object.defineProperty(wrapped, BINDING_CAPTURED, { value: true })
  Object.defineProperty(Plur.prototype, name, { ...d, value: wrapped })
}
