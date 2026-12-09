import type { AppendLog } from './append-log.js'
import type { BackendSelection } from './backend-selection.js'
import { systemClock, type Clock } from './clock.js'
import type { ConfigIssue, ConfigStatus } from './config.js'
import { getEmbeddingsEnableEpoch } from './embeddings.js'
import type { HookRunner } from './extensions/runner.js'
import type { ExtensionsResult } from './extensions/types.js'
import type { GitScopeOutcome } from './git-origin.js'
import type { RemedyHost } from './outbox-health.js'
import type { QueuedYamlStore } from './outbox-store.js'
import type { PinActor } from './pin-policy.js'
import type { ClientRuntime } from './plur/helpers.js'
import type { IndexSyncError } from './plur/types.js'
import type { ProvenanceStore } from './provenance-store.js'
import type { RerankerAdapter } from './rerankers/index.js'
import type { PlurConfig, StoreEntry } from './schemas/config.js'
import { readOperatorScope } from './scope-target.js'
import type { Requester } from './serve-rule.js'
import { FolderPolicyService } from './services/folder-policy.js'
import { ScopeGuardService } from './services/scope-guard.js'
import { StoreRouterService } from './services/store-router.js'
import { SessionScopeRegistry } from './session-scopes.js'
import type { IndexedStorage } from './storage-indexed.js'
import type { PGLiteAdapter } from './storage-pglite.js'
import type { PlurPaths } from './storage.js'
import { withAsyncLock, type AsyncLockOptions } from './store/async-lock.js'
import type { PrimaryStore } from './store/primary-store.js'
import type { QueueHoldStore } from './store/remote-only-store-guard.js'
import type { RemoteCapabilityCache, RemoteStore } from './store/remote-store.js'
import type { LlmFunction } from './types.js'

export interface ExtensionRunnerState {
  hooks: HookRunner | null
  configExtensions: boolean
  extensionLog: AppendLog | undefined
  noExtensions: string | null
  extensionLlmFunction: LlmFunction | undefined
  extensionResults: WeakMap<object, ExtensionsResult>
  observing: Set<Promise<void>>
  configHooks: { key: string; runner: Promise<HookRunner | null>; problems: string[] } | null
}

/**
 * Shared per-engine runtime state, caches, locks, and core services owned by one `Plur`
 * instance and shared across every lightweight `plur.forFolder(...)` scoped view.
 */
export class EngineRuntime {
  readonly paths: PlurPaths
  readonly readonly: boolean
  readonly clock: Clock
  readonly operatorScope: string | null = readOperatorScope()

  readonly folderPolicy: FolderPolicyService
  readonly storeRouter: StoreRouterService
  readonly scopeGuard: ScopeGuardService
  readonly sessionScopes = new SessionScopeRegistry()

  /** Engrams a url store confirmed on write — the only evidence a write left the machine; per object, never persisted. */
  readonly remoteDelivered = new WeakSet<object>()
  /** The folder default each routed save was made under. */
  readonly savedIn = new WeakMap<object, GitScopeOutcome | undefined>()
  /** Which server holds a returned engram, kept per object, never on the row (row fields are content-scanned). */
  readonly heldBy = new WeakMap<object, string>()
  /** Engrams of this process that the server holds for an admin's approval. */
  readonly heldForReview = new WeakSet<object>()
  /** Write-time reinforcements, keyed by the engram object `learn` returned. */
  readonly reinforced = new WeakMap<object, { decision: 'REINFORCE'; existing_id: string; existing_statement: string; swallowed: string }>()

  /** The primary store as opened; all primary engram state goes through a store, never `loadEngrams`/`saveEngrams` directly. */
  basePrimaryStore: PrimaryStore
  holdStore: QueueHoldStore | null = null
  queuedStore?: QueuedYamlStore
  /** File-backed secondary stores (config `stores:` and packs), memoised by path; always YAML. */
  readonly secondaryStores = new Map<string, PrimaryStore>()

  private _config: PlurConfig = {} as PlurConfig
  private _embeddingsConfigEpoch = getEmbeddingsEnableEpoch()
  configStamp = ''
  configIssues: ConfigIssue[] = []
  configStatus: ConfigStatus = 'missing'
  ignoredDuplicates: Array<{ entry: StoreEntry; duplicateOf: string }> = []
  readonly warnedDuplicateStores = new Set<string>()
  readonly warnedConfigIssues = new Set<string>()
  readonly warnedPinnedUnlisted = new Set<string>()

  backendSelection!: BackendSelection
  indexedStorage: IndexedStorage | null = null
  pgliteAdapter: PGLiteAdapter | null = null
  pgliteInitPromise: Promise<void> | null = null
  primaryEmbedPass: Promise<void> | null = null
  primaryEmbedRerun = false
  primaryEmbedDisabledNoticeDone = false
  lastIndexError: IndexSyncError | null = null
  readyPromise: Promise<void> = Promise.resolve()

  readonly lastInjectionByEngram = new Map<string, string>()
  readonly spreadDrops = { dropped_unresolvable: 0, dropped_retired: 0 }
  /**
   * Timestamps (ms) of recent LLM failures, newest last. A window, not a counter
   * reset on success: a reset across an `await` would erase other in-flight
   * failures and the breaker would never trip.
   */
  llmFailures: number[] = []
  llmDisabledUntil: number | null = null

  readonly signedInServers = new Set<string>()
  readonly outboxInFlight = new Set<string>()
  readonly outboxClaimTokens = new Map<string, string>()
  mintedCache: { day: string; ids: Set<string> } | null = null

  reranker: RerankerAdapter | null = null
  /** Logged once per instance if a reranker's cached self-eval is 'harmful'; advisory only, never auto-disables. */
  rerankerEvalAdvisoryDone = false
  embeddingFillStarts = 0
  embeddingFillChecking = false

  provenanceStoreInstance?: ProvenanceStore
  defaultActor: PinActor | undefined
  defaultRequester: Requester | undefined
  remedyHost: RemedyHost = 'terminal'
  ownRuntime: ClientRuntime | undefined
  warnedRuntime = false
  autoDiscover = true
  autoMigrate = false
  unsubscribeRenames: (() => void) | null = null

  readonly extensions: ExtensionRunnerState = {
    hooks: null,
    configExtensions: false,
    extensionLog: undefined,
    noExtensions: null,
    extensionLlmFunction: undefined,
    extensionResults: new WeakMap<object, ExtensionsResult>(),
    observing: new Set<Promise<void>>(),
    configHooks: null,
  }

  constructor(opts: {
    paths: PlurPaths
    basePrimaryStore: PrimaryStore
    readonly: boolean
    clock?: Clock
  }) {
    this.paths = opts.paths
    this.basePrimaryStore = opts.basePrimaryStore
    this.readonly = opts.readonly
    this.clock = opts.clock ?? systemClock
    this.folderPolicy = new FolderPolicyService(opts.paths)
    this.storeRouter = new StoreRouterService()
    this.scopeGuard = new ScopeGuardService(this.storeRouter)
  }

  /** Runtime-scoped capability cache shared by every RemoteStore opened for this engine. */
  get remoteCapabilities(): RemoteCapabilityCache {
    return this.storeRouter.capabilityCache
  }

  /** Pending `/me` capability promises keyed by `(apiBase, token)` for this engine. */
  get capabilityCache(): Map<string, Promise<string[]>> {
    return this.storeRouter.capabilityCache.pending
  }

  /** Settled capability sets keyed by `(apiBase, token)` for this engine. */
  get knownCapabilities(): Map<string, string[]> {
    return this.storeRouter.capabilityCache.known
  }

  /** Shared RemoteStore driver pool for this engine. */
  get remotePool(): Map<string, RemoteStore> {
    return this.storeRouter.remoteStores
  }

  /** Current loaded config for this engine; assigning records the current enable epoch. */
  get config(): PlurConfig {
    return this._config
  }

  set config(value: PlurConfig) {
    this._config = value
    this._embeddingsConfigEpoch = getEmbeddingsEnableEpoch()
  }

  /** Whether this engine's config disables embeddings (isolated from other engines, unless overridden via `setEmbeddingsEnabled(true)`). */
  get embeddingsDisabled(): boolean {
    return this._config.embeddings?.enabled === false
      && getEmbeddingsEnableEpoch() === this._embeddingsConfigEpoch
  }

  /** Current engine clock time. */
  now(): Date {
    return this.clock()
  }

  /** Run a read-modify-write under exclusive access to `store`. */
  async withStoreLock<T>(
    store: PrimaryStore,
    path: string,
    fn: () => Promise<T>,
    onBeforeLocked?: () => void,
    lockOptions?: AsyncLockOptions,
  ): Promise<T> {
    const lockKey = store.location ?? path
    const guarded = async (): Promise<T> => {
      onBeforeLocked?.()
      return await fn()
    }
    if (store.withExclusiveAccess) return await store.withExclusiveAccess(guarded)
    return await withAsyncLock(lockKey, guarded, lockOptions)
  }

  /** Detach shared-store listeners owned by this runtime. */
  close(): void {
    this.unsubscribeRenames?.()
    this.unsubscribeRenames = null
  }
}
