export { PlurError, type PlurErrorCode } from './errors.js'
export { EngineRuntime, type ExtensionRunnerState } from './runtime.js'
export type { FolderBinding } from './services/folder-policy.js'
export { engramContentFields, LEARN_CONTENT_FIELDS, LEARN_CONTEXT_FIELD_ROLES, learnContextContent } from './content-fields.js'
export { ENTERPRISE_SETUP_COMMAND, enterpriseRecoveryHint, formatSaveDestination, formatServerSessionLine, type SaveDestinationInput, type ServerSessionState } from './save-destination.js'
export { inspectStoreUpkeep, describeLeftovers, type StoreUpkeep, type SchemaHealth, type LeftoverKind } from './store-upkeep.js'
export { SyncJoinNeededError } from './sync-join.js'
export { shutdownModels } from './shutdown-models.js'
export { notePlanFile } from './plan-files.js'
export { plurRoot } from './plur-home.js'
export { probeGit, samePath, type GitProbeResult } from './git-probe.js'
export { disagreeingRoots, gitDefaultScope, loadGitScopeSources, type GitScopeOutcome, type GitScopeSource } from './git-origin.js'
export { AddRemoteStoreError, BOOKKEEPING_RESERVE_MS, DEFAULT_REMOTE_WRITE_TIMEOUT_MS, sanitizeClientRuntime } from './plur/helpers.js'
export type {
  AddRemoteStoreOptions, AddRemoteStoreResult, AddStoreOptions, AddStoreResult,
  CheckResult, DeliveryDetails, DeliveryInfo, EnrichApplyResult, EnrichPlan, EnrichPlanItem,
  ExtensionCheckResult, IndexSyncError, IngestCandidate, IngestOptions, LearnDelivery,
  LearnRoutedOptions, MutationOutcome, NearDuplicatesResult, OfferableScopesResult, OutboxReasonCode,
  PinnedQuota, RegisterDiscoveredResult, RegisterEnterpriseServerOptions, RegisterEnterpriseServerResult,
  RegisterScopeResult, ReinforcementInfo, RemoteEndpointTokenGroup, RemoteHealth, RemoteScopeDiscovery,
  RemoteTokenExpiry, RepairHashesResult, ReportFailureResult, RerankerEvalStatus, RerankerSelfEvalOptions,
  RerankerSelfEvalResult, RescopeApplyResult, RescopeOptions, RescopePlan, RescopePlanItem, RescopeResult,
  SaveMetaEngramsResult, ServerDiscoveryOutcome, ServerStoreCheck, SourceEntry, StatusResult, StoreSummary,
  TensionsConfig, UploadCandidate, VerifyRemoteStoreResult,
} from './plur/types.js'

export { AsyncMutex, KeyedAsyncMutex } from './async-mutex.js'
export { computeConfidence, computeMetaConfidence, confidenceBand } from './confidence.js'
export { givenRatings } from './feedback.js'
export { classifyPolarity } from './polarity.js'
export { canonicalize, findProjectConfigPath, readProjectConfig, readProjectConfigFromPath, type ProjectConfig } from './project-config.js'
export { NO_SESSION, SessionScopeRegistry } from './session-scopes.js'
export { pendingStoreLockOps, takeOverLockSync, EMPTY_LOCK_GRACE_MS } from './store/async-lock.js'
// The trust gate a project's REMOTE settings must pass before an adapter may
// route prompt text to the host they name. Lives in core, not the CLI, so
// out-of-package adapters (@plur-ai/opencode) take the capability and the gate
// together rather than copying one without the other. See project-remote.ts.
export {
  projectRemoteRefusalNotice, projectRemoteSuppressedNotice, projectRemoteWithheldNotice, resolveProjectRemote, trustCommand,
  resolveProjectRemoteFromConfig, type ProjectRemote,
  type TrustChecker,
} from './project-remote.js'
// Directory trust — a one-time per-directory grant
// (`plur trust`) an adapter should require before adopting behaviour-changing
// configuration it finds on disk (a `.plur.yaml` scope, say) from a directory
// the user opened but never explicitly vetted. See trust.ts for the model.
export { coveringTrustedAncestor, isDirectoryTrusted, listTrustedDirectories, trustDirectory, untrustDirectory } from './trust.js'
// The owner check — one answer to "did the owner, not the agent, ask for
// this?" for pins, folder decisions, trust, `plur remote` and extension
// approval. Friction, not a security boundary. See owner-gate.ts.
export {
  AGENT_ENV_MARKERS, agentEnvironmentMarker, checkOwnerTerminal, confirmOwner, OwnerGateError, ownerTerminalState, requireOwnerTerminal,
  type OwnerConfirmation, type OwnerRefusalReason, type OwnerTerminalIO, type OwnerTerminalPass, type OwnerTerminalRefusal,
  type OwnerTerminalRequest, type OwnerTerminalState,
} from './owner-gate.js'
// The folder decision for a command run in a shell (`plur`, `claw`): why a
// memory command must not run in this folder. See memory-gate.ts.
export {
  commandFolderPolicy, commandFolders, folderMapProblemText, memoryRefusal,
  type MemoryRefusal, type MemoryRefusalCode, type MemoryRefusalOptions,
} from './memory-gate.js'
// Locked memories: changed only with the owner's confirmation. See locked.ts.
export { isLockedMemoryError, isOwnerLocked, LockedMemoryError, type OwnerConfirmedOption } from './locked.js'
// The one rule for a folder whose files PLUR believes or deletes. See private-dir.ts.
export { ensurePrivateDir, folderCodeFallbackDir, isOwnDir, isPrivateDir } from './private-dir.js'
// What an editor session is, and the files its hooks keep. See session-files.ts.
export {
  endSession, findCheckpoint, hookSessionDir, hookSessionKey, hookSessionKeys, linkedSessionKeys, linkSession, safeSessionKey, SESSION_FILE_MAX_AGE_MS, sharedSessionDir, sweepSessionFiles,
} from './session-files.js'
// Folder map — the user's on/off/ask, default scope and trust
// decisions per folder, in <PLUR home>/folders.yaml. See folders.ts.
export {
  answerFolderNotNow, folderEntryIsRelative, folderNotNowGiven, clearFolderTrust, consumeFolderNonce, coversHomeOrRoot, endFolderNonceSession, findPlurMarker, FOLDER_HOST_START_TOLERANCE_MS, FOLDER_NONCE_TTL_MS, FolderMapError, folderMapPath, folderMapProblem, folderNonceOutstanding, folderOffEntries, folderPatternMatches,
  folderPatternSpecificity, hasOwnFolderDecision, hostFolderNonces, issueFolderNonce, loadFolderMap, mergeWithheld, removeFolderEntry, removeLegacyTrustEntry, repairFolderMap, resolveFolderPolicy, sameFolderPath, saveFolderMap, setFolderEntry, sweepFolderNonces, verifyFolderNonce, workspaceFolderScope,
  workspaceScopeDecision, type FolderAnswer, type FolderAskHost, type FolderChange, type FolderEntry,
  type FolderMap, type FolderMapErrorCode,
  type FolderMapFault,
  type FolderMapProblem,
  type FolderMapRepairResult, type FolderMode, type FolderPolicy, type WithheldServers,
  type FolderPolicySource, type WorkspaceScopeDecision,
} from './folders.js'
// remote-only folders: what a bound instance
// refuses and how it says so. See remote-only.ts and Plur.bindFolder.
export { FOLDER_MAP_TEMPLATE, renderFolderMapText } from './folder-map-text.js'
export { isRemoteOnlyQueued, withoutRemoteOnlyQueued } from './remote-only-rows.js'
export {
  remoteOnlyRefusalMessage, remoteOnlySessionLine, remoteOnlyUnservedNotice, RemoteOnlyWriteError, type RemoteOnlyBinding, type RemoteOnlyRefusal, type RemoteOnlyStatus,
} from './remote-only.js'
export { ScopeLockedError, scopeLockLine, type ScopeLock } from './scope-lock.js'
// Pinpointing and repairing a broken folders.yaml: pure text checks.
export {
  checkFolderMapText, describeFolderMapIssues, planFolderMapRepair, unifiedDiff, type FolderMapCheck, type FolderMapIssue, type FolderMapRepairPlan,
} from './folder-map-check.js'
// The one-time folder question and an `on` folder's session settings,
// shared by the CLI's editor hooks and the opencode plugin. See folder-ask.ts.
export {
  claimSkippedStoreHint, clearFolderAsk, folderAsk, folderAskOnce, escapedPath as folderEscapedPath, folderMarkerDir, folderRepairCommand,
  folderSetOnCommand, hostFolderAsk, isFolderAskText, memoryOffNotice, sessionSettings, skippedStoreHintClaimed, skippedStoreHintLine,
  skippedStoreNotice, type FolderAsk,
  type FolderAskAnswer, type FolderAskOptions,
  type FolderAskScopeRanker,
} from './folder-ask.js'
export { suppressionProblem } from './suppression-store.js'
// Shell arguments and `plur …` command lines: the one implementation. Also
// published on its own as `@plur-ai/core/shell`. See shell.ts.
export {
  escapedText, isDefaultStore, isDisplaySafeText, plurCommand, scopeArg, shellArg, shellArgProblem, SCOPE_GRAMMAR,
  type PlurCommandArg, type PlurCommandOptions, type ShellArgProblem, type ShellOptions,
} from './shell.js'
// Shared memory system-prompt renderer: one
// implementation so @plur-ai/claw and @plur-ai/opencode render the PLUR
// memory block byte-identically instead of each vendoring a copy.
export { SHIPPED_CLAW_SECTIONS, SHIPPED_CURSOR_RULES, SHIPPED_PLUR_SECTIONS } from './instruction-history.js'
export { backupFile, hasStandaloneMarker, InstructionWriteRefused, isShippedText, removeInstructionSections, upsertInstructionSection, writeWithBackup, type InstructionSectionOptions, type InstructionSectionResult, type ShippedDigest } from './instruction-section.js'
export { PLUR_MEMORY_INSTRUCTIONS, renderMemoryBlock } from './memory-block.js'
// Shared learning-extraction heuristics: one
// implementation so @plur-ai/claw and @plur-ai/opencode derive learning
// candidates identically instead of each vendoring a copy.
export { EngramStoreShrinkError, EngramStoreUnreadableError } from './engrams.js'
export { computeIdf, engramSearchText, termMatches, SEARCH_TEXT_VERSION, SEARCH_INDEX_VERSION, type CorpusStats } from './fts.js'
export { extractLearnings, extractSelfReportedLearnings, isCorrection, type LearnableMessage, type LearnCandidate } from './learner.js'
export { detectCorrectionPrompt, type DetectionResult } from './correction.js'
export { DomainCoverageSchema, EvidenceEntrySchema, FalsificationSchema, HierarchyPositionSchema, MetaConfidenceSchema, MetaFieldSchema, StructuralTemplateSchema } from './schemas/meta-engram.js'
export type { DomainCoverage, EvidenceEntry, Falsification, HierarchyPosition, MetaConfidence, MetaField, StructuralTemplate } from './schemas/meta-engram.js'
// Exported for store-repair tooling, which must read the RAW store rows.
// `Plur.list()` goes through `_filterEngrams`, which merges packs in and drops
// inactive/expired engrams — fine for recall, wrong for a repair pass, which
// would then miss stale rows and try to "fix" pack entries it does not own.
export { loadEngrams, saveEngrams } from './engrams.js'
export {
  BACKUP_DIR, listBackups, maybeDailyBackup,
  validateStore,
} from './backup.js'
export type { BackupEntry, BackupOutcome, StoreValidity } from './backup.js'
export { planRestore, restoreBackup, type RestorePlan, type RestoreResult, restoreFolderRefusal, type ForgottenMemory, type RestoreOptions } from './restore.js'
export { computeContentHash, sameContent, isHashable, normalizeStatement } from './content-hash.js'
export { buildDedupPrompt, parseDedupResponse } from './dedup.js'
export { bareEngramId, legacyStorePrefix, namespaceEngramId, parseNamespacedId, storePrefix } from './engrams.js'
export { freshTailBoost } from './fresh-tail.js'
export { type Clock, type ClockOption } from './clock.js'
export { withoutForgottenText, historyQuotes } from './history.js'
export { appendHistory, appendHistoryStamped, attestStore, canonicalEventBytes, clearChainHeadMemCache, computeEventHash, computeQueryHash, countInjectionEvents, emitCheckpoint, findLatestInjectionFor, generateEventId, generateInjectionId, hashEngramsFile, listHistoryMonths, readAssociationHistory, readChainHead, readCoInjections, readHistory, readHistoryForEngram, sortKeysDeep, tailSeekLastHash, type AssociationChange, type AssociationPoint, type AssociationSeries, type CheckpointData, type CheckpointSigningOptions, type CoInjectionData, type CoInjectionEvent, type CoInjectionReadResult, type HistoryEvent, type InjectionEventCounts, type InjectionSource } from './history.js'
export { assignLayer, formatLayer1, formatLayer2, formatLayer3, formatWithLayer, type InjectionLayer } from './inject.js'
export { selectUnified, buildUnifiedPool, buildInjectionQuery, rankForInjection, packUnified, type RelevanceSignals, type RelevanceSignalName, type UnifiedConfig, type UnifiedResult } from './inject-unified.js'
export { estimateTokens, pinnedShareRatio, pinnedHardCap, effectivePinnedPriority } from './inject.js'
export { scanForInversions, type InversionSuspect } from './inversion-scan.js'
export { ALL_MIGRATIONS, CURRENT_SCHEMA_VERSION, getSchemaVersion, rollbackMigrations, runMigrations, setSchemaVersion, type Migration, type MigrationResult, type StoreMigration } from './migrations/index.js'
export {
  classifyOutboxFailure, credentialChanged, describeHeld, describeNeedsAction, describeOutboxForSession, flushAfterFailedSync, groupNeedsActionByReason, nextStepCommands, nextStepProse, type NeedsActionGroup, NEEDS_ACTION_RETRY_MS, OUTBOX_CLAIM_ERROR_PREFIX, summarizeOutbox, type OutboxFailureInput, type OutboxState, type OutboxSummary, type OutboxVerdict, type RemedyHost,
} from './outbox-health.js'
export { orderBySupersedes } from './outbox-order.js'
export { dropProfileOf, generateProfile, getProfileForInjection, loadProfileCache, markProfileDirty, profileNeedsRegeneration, saveProfileCache, type ProfileCache } from './profile.js'
export { computeReceipt } from './receipt.js'
export type { Receipt, ReceiptInput, ReceiptTopEntry } from './receipt.js'
export { ScopeMetadataSchema, ScopeSensitivitySchema, SENSITIVITY_CATEGORIES, type ScopeMetadata, type ScopeSensitivity, type SensitivityCategory } from './schemas/scope-metadata.js'
export { decideAutoRoute, rankScopes, SCOPE_MATCH_THRESHOLD, SUGGEST_DISPLAY_MIN_CONFIDENCE, WEIGHT_TAG, type AutoRouteDecision, type DecideAutoRouteOptions, type RankScopesOptions, type ScopeCandidate, type ScopeSignals, type ScopeSource } from './scope-routing.js'
export { assertScopeNamesATarget, isLocalOnlyScope, isStorelessScope, operatorScopeProblem, personalStoreEntry, readOperatorScope, STORELESS_SCOPE_FAMILIES } from './scope-target.js'
export { detectPromptInjection, detectSecrets, detectSensitive, scanRecord, sensitivityCategory } from './secrets.js'
export { admitWrite, changeWarnings, MAX_STATEMENT_BYTES, refusalError, WriteRefusedError } from './write-gate.js'
export type {
  WriteAdmission, WriteAdmitted, WriteChange, WriteChangeKind, WriteOperation, WritePolicy, WriteRefusalCode, WriteRefused, WriteRequest,
} from './write-gate.js'
export type { FindingKind, RecordFinding } from './secrets.js'
export { buildSessionManifest, canonicalManifestBytes, computeRecordHash, RECORD_HASH_FIELDS, SESSION_MANIFEST_SCHEMA, verifySessionManifest, type ManifestCheck, type ManifestEntry, type ManifestRole, type ManifestVerification, type SessionManifest, type WormPutResult, type WormStore } from './session-manifest.js'
export { resolveScopeTarget, ScopeConflictError, type ScopeTarget } from './store-resolver.js'
export { authenticatedFetch, RemoteConfigurationError } from './store/authenticated-fetch.js'
export { RemoteHttpError, TOKEN_ENV_UNSET_RE, tokenEnvUnsetDetail, TokenEnvUnsetError, tokenEnvUnsetFix, tokenEnvUnsetMessage } from './store/remote-store.js'
export { autoSummary, generateSummary, needsSummary } from './summary.js'

// Scope-family predicates live in the leaf module `scope-util.ts` to break a
// module cycle: `inject.ts` (imported by index.ts) needs `isPersonalScope`, and
// importing it from here would form index → inject → index.
export { isPersonalScope, isScopeWithin, isSharedScope, makeVisibilityPredicate, scopeAllowFilter, SHARED_SCOPE_PREFIXES } from './scope-util.js'
export { serveMarkFields, serveMarks, serveMarkText, type ServeMarks } from './serve-marks.js'
export { compileServe, decideServe, serveColumns, servePredicate, SERVE_TABLE } from './serve-rule.js'
export type {
  Readers, RefuseReason, Requester, ServableEngram, ServeAction, ServeColumns, ServeContext, ServeDecision,
  ServeMark, ServePredicate, ServePurpose, ServeRequest, SuppressedHash,
} from './serve-rule.js'
export { ForgetNeedsOwnerError, isForgetNeedsOwnerError } from './plur/forget-matching.js'
export type { ForgetMatch, ForgetMatchingResult, SuppressionInfo } from './plur/forget-matching.js'
export { hasRestrictedReaders, parseReaders } from './readers.js'
export { extractUserFacts, type ConversationTurn } from './user-facts.js'
export { effectiveVisibility, isStoredPrivate, type Visibility } from './visibility.js'
export { detectPlurStorage, type PlurPaths } from './storage.js'
export { pruneBackups, registerClaudeUserMcp, type RegisterClaudeUserMcpOptions, type RegisterClaudeUserMcpResult } from './claude-user-config.js'
export {
  loadConfig, readConfig, updateConfigFile, storeEntryForDisk, tokenFromEnv,
  ConfigUnreadableError, ConfigInvalidError,
  type ConfigIssue, type ConfigStatus, type ConfigReadResult, type ConfigDocument, type ConfigUpdate, type ConfigUpdateOptions,
} from './config.js'
export {
  asDerivedIndex, DERIVED_INDEX_DEFAULTS, EF_SEARCH_FILTER_HEADROOM,
  efSearchFor, EXACT_VECTOR_INDEX,
  PGVECTOR_DEFAULT_EF_SEARCH, requiresIndexSync, type VectorElementFormat, type VectorIndexKind,
  type VectorIndexStrategy,
} from './storage-adapter.js'
export type {
  DerivedIndexAdapter, ScopeRestriction,
  StorageAdapter, StorageAdapterRole, StorageFilter,
  VectorSearchHit,
} from './storage-adapter.js'
export { IndexedStorage } from './storage-indexed.js'
export { PGLiteAdapter, type PGLiteAdapterOptions, type VectorPrecision } from './storage-pglite.js'
export { classifyStoreDuplicates, removePrimaryStoreEntries, type IgnoredStoreEntry, type StoreDuplicateReport } from './store-duplicates.js'
// Server-Postgres backend (ADR-0005): store AND index in one engine.
export {
  BACKEND_TIERS,
  POSTGRES_MIN_ENGRAMS, resolveBackendTier, SQLITE_MIN_ENGRAMS, type BackendSelection,
  type BackendSelectionInput,
  type BackendSelectionReason, type BackendTier,
} from './backend-selection.js'
export { exportPgliteEmbeddingsToCache, type PgliteEmbeddingsExportReport } from './pglite-embeddings-export.js'
export { MemoryPrimaryStore, ReadonlyStoreError, ReadonlyStoreGuard, withAsyncLock, YamlPrimaryStore, type PrimaryStore, type PrimaryStoreKind } from './store/index.js'
// Embedding primitive — public so alternative store backends can compute
// vectors identically to core's hybrid search (same model + EMBED_DIM). The
// model identity and EMBED_DIM are a stable contract; changing them is breaking
// for any consumer that persists vectors. See embeddings.ts.
export { semanticSearchNotice, semanticSearchProblem } from './embeddings.js'
export { claimSemanticSearchNotice, embedderHome, embeddingLibrary, hasNativeRuntime, installedEmbedderVersion } from './embedders/library.js'
export { DEFAULT_EMBEDDER, EMBEDDER_NAMES, resolveEmbedderName, type EmbedderAdapter, type EmbedderName } from './embedders/index.js'
export { _appendEmbeddingCacheEntries, activeEmbedderDim, allowBackgroundModelLoad, cosineSimilarity, embed, EMBED_DIM, embedderStatus, isEmbeddingsEnabled, semanticModelState, setEmbeddingsEnabled, type EmbedderStatus } from './embeddings.js'
// Reranker surface — factory + runtime status so MCP/CLI can
// probe reranker health (plur_doctor) and surface non-engagement on recall.
// _setCachedReranker/_resetRerankerCache are test seams for exercising
// failure paths without downloading the real ~300 MB model.
export {
  _resetRerankerCache, _setCachedReranker, classifyRerankerFailure, DEFAULT_RERANKER, getReranker, isRerankerOff, modelCacheFolder, RERANKER_NAMES, rerankerStatus, resetRerankerStatus, resolveRerankerName, type RerankerFailureKind, type RerankerName, type RerankerRuntimeStatus,
} from './rerankers/index.js'
export type { RerankerAdapter } from './rerankers/types.js'
// Per-store reranker eval gate — the self-check that must pass before
// anyone flips reranking on by default for a store. Advisory only.
export type { SimilarityResult } from './embeddings.js'
export {
  isRerankerEvalStale, loadRerankerEvalCache, RERANKER_EVAL_BENEFIT_THRESHOLD, RERANKER_EVAL_COUNT_DRIFT, RERANKER_EVAL_HARM_THRESHOLD, RERANKER_EVAL_MIN_PROBES, RERANKER_EVAL_STALENESS_MS, rerankerEvalAdvisory, rerankerEvalCachePath, runRerankerSelfEval, saveRerankerEvalResult, synthesizeProbeQuery, type RerankerEvalOptions, type RerankerEvalResult, type RerankerEvalVerdict,
} from './reranker-eval.js'
export type { SyncRemoteType, SyncResult, SyncStatus } from './sync.js'
/**
 * File-write primitives, exported so packages OUTSIDE core write files the same
 * way core does (lock + atomic replace) instead of re-implementing them and
 * drifting in the unsafe direction.
 */
export { initActorKey, keyFingerprint, keysDirFor, keysRegistryPath, loadKeysRegistry, loadPrivateKeyBuffer, lookupPublicKey, privateKeyPath, registerPublicKey, safeFileName, signWithActorKey, verifySignature, type KeysRegistry, type PublicKeyEntry } from './actor-keys.js'
export { lockFile, withLock } from './file-lock.js'
export { atomicWrite, CONFIG_FILE_MODE } from './atomic-write.js'
export { withDeadline, DEADLINE_MISSED } from './deadline.js'
// Extensions (experimental, apiVersion 1): the types an extension is written against.
export type {
  AfterServeEvent, AfterServeResult, AfterWriteEvent, AfterWriteOperation, BeforeServeRequest, BeforeServeResult, BeforeWriteEvent,
  BeforeWriteOperation, BeforeWriteResult, CheckContext, CoInjection, ExtensionCheck, PriorWork, SessionEndEvent, SessionEndResult, SessionStartEvent, SessionStartResult, ExtensionActivity, ExtensionLearnContext, ExtensionMemory, ExtensionMemoryReads, ExtensionMemoryUpdate, ExtensionOperationDefinition, MemoryPair, ExtensionHooks, ExtensionJob, ExtensionOperation, ExtensionRecord, ExtensionRecords,
  ExtensionRegistration, ExtensionReport, ExtensionReportEntry, ExtensionsResult, FilterServedResult, HookContext, HookName,
  JobContext, MigrateContext, ObserverResult, OutcomeEvent, PlurExtension, PolicyHook, SavedMemory, RankItem, RankResult, ServeCriteria, ServedItem, ServeOperation, SetupContext,
} from './extensions/types.js'
// Installing, approving and looking at extensions: what `plur extensions` is
// built from. No MCP tool uses the ones that change anything.
export { MemoryAppendLog, FileAppendLog, type AppendLog, type LogRecord } from './append-log.js'
export { EXTENSIONS_ENV, extensionsSwitchedOff, inspectExtensions, loadApprovedExtension, perSaveRecordsProblem, type ApprovedExtensionTarget, type ExtensionInspection, type ExtensionState, type LoadApprovedExtensionOptions } from './extensions/loader.js'
export { policesOf, policyStandIn, type Polices } from './extensions/policy-fallback.js'
export {
  approvalRequest, approveExtension, configureExtension, extensionInUse, purgeRecords, recordsFolder, removeExtension, setExtensionEnabled, type ApprovalRequest,
} from './extensions/manage.js'
export { ENTRY_FILE, hashPackageTree, packageDir, PERMISSIONS, readExtensionManifest, type ExtensionManifest, type ExtensionPermission } from './extensions/package-tree.js'
export { extensionRecords, extensionsDir, recordStreams, type RecordStream } from './extensions/records.js'
export { extensionNameProblem } from './extensions/names.js'
export { ExtensionRefusedError } from './extensions/report.js'
export { ExtensionNotAllowedError } from './extensions/memory.js'
export { ExtensionLlmError } from './extensions/llm.js'
export type { ExtensionDescription, ExtensionJobResult, HeldDraft } from './plur/extensions.js'
export { heldBy } from './plur/write-pass.js'
export type { FeedbackOptions, StoreOption } from './plur/feedback-pin.js'
export type { ForgetOptions } from './plur/forget-rescope.js'
export type { KeywordRecallResult } from './plur/recall.js'
export { rememberExtension } from './extensions/slots.js'
export { hashStoreFile, verifyChain, type BreakReason, type ChainBreak, type ChainFork, type ChainVerifyOutcome, type ChainVerifyResult, type SignatureResult, type SignatureVerdict, type VerifyChainOptions } from './verify-chain.js'
/**
 * Owner-only protection: `writeConfigFile` is how config.yaml is
 * written; `protectOwnerOnly` / `checkOwnerOnly` are the one rule for files
 * that hold a secret (the installer's backups and key file reuse them).
 */
export { writeConfigFile } from './config-file.js'
export { describeHeldClaims, type HeldServerClaims } from './server-claims.js'
export { credentialFileMode } from './credential-mode.js'
export { offlineByEnv, offlineInferred, offlineNow, updateCheckDisabledByEnv } from './offline.js'
export { checkOwnerOnly, currentWindowsAccount, currentWindowsSid, defaultOwnerOnlyExec, protectOwnerOnly, windowsSystemRoot, windowsSystemTool, type OwnerOnlyCheck, type OwnerOnlyExec, type OwnerOnlyOptions, type OwnerOnlyResult } from './owner-only.js'
export { _resetRemoteCapabilityCache, _resetRemoteHostBreaker, clearRemoteHostDown, FEEDBACK_SOURCE_CAPABILITY, markRemoteHostDown, RemoteCapabilityCache, remoteHostDownRemainingMs, salvageRemoteRow } from './store/remote-store.js'
export { buildBatchContradictionPrompt, buildContradictionPrompt, daysApart, domainSegmentsOverlap, engramDate, engramOrigin, getCandidatePairs, getCandidatePairsDetailed, inTemporalDomain, MEASURED_UNDER_CONFIDENCE_CAP, MEASURED_UNDER_DIMENSIONS, measuredUnderDiffers, measuredUnderGateApplies, parseBatchContradictionResponse, parseContradictionResponse, scanForTensions, scopesOverlap, SNAPSHOT_CONFIDENCE_CAP, statementOverlap, subjectsOverlap, temporalDiscountFactor, type CandidatePairOptions, type CandidatePairs, type ContradictionVerdict, type JudgeStatement, type TemporalGateOptions, type TensionPair, type TensionScanOptions, type TensionScanResult, type TensionSkips } from './tensions.js'
export { olderOrEqual, parseSemver, plurNpxPin, type McpLaunch } from './mcp-launch.js'
export { PLUR_PACKAGE, UPDATE_COMMAND, checkForUpdate, clearVersionCache, getCachedUpdateCheck, minorVersionsBehind, settleVersionChecks, updateCheckOffline, VERSION_CHECK_FAILURE_TTL_MS, VERSION_CHECK_SUCCESS_TTL_MS, formatUpdateCheckFailure, type VersionCheckResult, type UpdateCheckFailure, type CheckForUpdateOptions } from './version-check.js'
export { npmLatest, resolveNpmCli, type NpmLatestResult } from './npm-latest.js'
// Tension lifecycle persistence
export { TensionCategorySchema, TensionRecordSchema, TensionStatusSchema, type TensionCategory, type TensionRecord, type TensionStatus } from './schemas/tension.js'
export { categorizeTension, generateTensionId, loadTensions, saveTensions, tensionPairKey } from './tension-store.js'
// Capability canary & .plur capsules
export { CapabilityCanary, type CanaryStatus, type Capability } from './capability-canary.js'
export { readCapsule, verifyCapsuleIntegrity, writeCapsule } from './capsule.js'
export type { ReadCapsuleResult, WriteCapsuleOptions } from './capsule.js'
export { checkPackGlobalScopeGate, comparePackVersions, isTransientPackDir, PACK_TRUST_NOTE, shortPackIntegrity, unregisteredPackDirs } from './packs.js'
export type { InstallOptions, InstallResult, NeutralizedCounts, PackIntegrityMigrationReport, PackProvenanceView, PackScopeGateResult, PreviewResult, PrivacyIssue, PrivacyScanResult, ProjectionDiff, RegistryEntry, UnregisteredPackDir } from './packs.js'
export type { PackProjectionMigrationReport, UpdatePackOptions, UpdatePackResult } from './plur/pack-projection.js'
export {
  CAPSULE_FLAG_RESERVED_MASK, CAPSULE_FLAGS, CAPSULE_MAGIC,
  CAPSULE_MAGIC_HEX, CAPSULE_SIZE_LIMITS, CapsuleHeaderSchema, ED25519_SIG_LEN, FORMAT_VERSION_V1, hasFlag, ManifestSummarySchema, parseCapsulePreamble, PayloadDescriptorSchema, PREAMBLE_LEN, ProducerSchema, serializeCapsulePreamble, SignerSchema, SUPPORTED_FORMAT_VERSIONS,
} from './schemas/capsule.js'
export type { CapsuleHeader, CapsulePreamble, ManifestSummary, PayloadDescriptor, Producer, Signer } from './schemas/capsule.js'
export { ServerStoreEntrySchema, DEFAULT_INJECTION_BUDGET } from './schemas/config.js'
export {
  resolveInjectionOverhaul, resolvePinningConfig, resolveConsolidateConfig, resolveLearnConfig, invalidOverhaulConfigKeys,
  INJECTION_OVERHAUL_DEFAULTS, PINNING_DEFAULTS, CONSOLIDATE_DEFAULTS, LEARN_DEFAULTS,
  type InjectionOverhaulSettings, type PinningSettings, type ConsolidateSettings, type LearnSettings,
} from './schemas/config.js'
export {
  CHANGE_JOURNAL_FILE, CHANGE_JOURNAL_ROTATED_FILE, changeJournalPath, changeJournalMaxBytes, isRedactedRow, ChangeRedactedError, UNDO_BOOKKEEPING_FIELDS, CO_ACCESS_FIELD, readChangeJournal, newChangeId, canonicalRow, findUndoConflicts,
  ChangeJournalError, ChangeJournalUnsupportedError, ChangeNotFoundError, ChangeAlreadyUndoneError, ChangeConflictError,
  type ChangeRecord, type ChangeRowSnapshot, type ChangeTx, type PendingChange, type UndoChangeOptions, type ChangeConflictRow,
} from './change-journal.js'
export {
  candidatePairs, completeLinkageClusters, blockKeyFor, polarityOf, mixedPolarity, protectedReasons, clusterProtectedReasons, mergeBase, nonBaseMembersCarryContent, structuredBodyOf,
  nightlySeed, seededSample, seededRandom, buildConsolidationPrompt, parseConsolidationResponse,
  mergeEngrams, retireInto, remapReferences, assertConsolidationPlan, approvalStatementHash, approvalCovers,
  ConsolidateError, ConsolidateApplyDisabledError, ConsolidateTrialRequiredError, ConsolidatePlanInvalidError,
  CONSOLIDATE_QUEUE_FILE, CONSOLIDATE_STATE_FILE, CONSOLIDATE_QUEUE_MAX_BYTES, CONSOLIDATE_QUEUE_KEEP_ENTRIES,
  CONSOLIDATE_CHANGE_KIND, CONSOLIDATION_PLAN_KIND, PARAPHRASE_QUEUE_THRESHOLD,
  type ConsolidationPlan, type PlanCluster, type PlanMember, type ConsolidationItem, type NeighbourPair, type Cluster,
  type ClusterDecision, type ProtectedReason,
  type ConsolidatePlanOptions, type ConsolidateApplyOptions, type ConsolidateApplyResult, type StoreHealth, type ConsolidateSkipReason,
} from './consolidate.js'
export {
  hashSeed, mulberry32, groupBy,
} from './prng.js'
export { DEDUP_DECISION_GUIDE } from './dedup.js'
export { collapseLineTerminators } from './sanitize.js'
export { readersKey } from './readers.js'
export { engramVectors } from './embeddings.js'
export { generateEngramId } from './engrams.js'
export { logger } from './logger.js'
export {
  ENRICH_KINDS, KIND_TO_MEMORY_CLASS, TASK_FAMILIES, OUTCOMES, ENRICHER_VERSION, MAX_STRUCTURED_BODY_CHARS,
  MAX_CUSTOM_STRUCTURED_KEY_BYTES, MAX_CUSTOM_STRUCTURED_DEPTH, RESERVED_STRUCTURED_DATA_KEYS,
  validateLearnStructuredData, StructuredDataError, buildEnrichPrompt, parseEnrichReply, isEnriched, enrichRow,
  type EngramKind, type TaskFamily, type Outcome, type LearnStructuredData, type EnrichLabel, type EnrichmentBlock,
} from './enrich.js'
export {
  FORBIDDEN_NESTED_KEYS, MAX_CONTRAINDICATION_CHARS, MAX_CONTRAINDICATIONS_ITEMS,
  MAX_JSON_EXTENSION_DEPTH, MAX_RECONSIDER_WHEN_ITEM_CHARS, MAX_RECONSIDER_WHEN_ITEMS,
  MAX_VERTICAL_NAMESPACE_BYTES, deepJsonEqual, sanitizeBoundedJsonValue,
  validateContraindications, validateEpistemic, validateReconsiderWhen, validateVerticals,
} from './verticals.js'
export {
  RECOMMENDED_RICHNESS_FIELDS, STRICT_REQUIRED_FIELDS, StrictLearnError,
  assessLearnCompleteness, assertStrictLearnContext,
  type LearnCompleteness, type LearnCompletenessTier,
} from './learn-completeness.js'
export {
  pinDecision, pinRequestOf, buildPinRequest, asPinRequested, withoutPinRequest, isPinTransition, isPinEscalation, pinEscalationDenied,
  computePinFitReport, formatPinOverflowLine, formatPendingPinRequestsLine, comparePinTiebreak, isProhibition,
  PinDeniedError,
  type PinActor, type PinDecision, type PinRequest, type PendingPinRequest, type PinFitReport, type PinFitEntry,
} from './pin-policy.js'
export {
  auditPins, buildPinAuditPrompt, parsePinAuditResponse, validatePinAuditProposal, planPinApply,
  PIN_AUDIT_PROPOSAL_KIND, PIN_AUDIT_PROPOSAL_VERSION, PIN_AUDIT_BATCH,
  type PinAuditProposal, type PinAuditItem, type PinAuditClass, type PinApplyOutcome,
} from './pin-audit.js'
export type { PlurConfig, ScopeRoutingConfig, StoreEntry } from './schemas/config.js'
export {
  EpistemicFailureCauseSchema, EpistemicSchema, EpistemicStatusSchema,
  ExtractionProvenanceSchema, getExtractionProvenance, MeasuredUnderSchema,
  VERTICAL_NAMESPACE_RE, VerticalsSchema,
  type ExtractionProvenance,
} from './schemas/engram.js'
export type {
  Engram, Epistemic, EpistemicFailureCause, EpistemicStatus, MeasuredUnder, PreviousVersionRef, Verticals,
} from './schemas/engram.js'
export type { Episode } from './schemas/episode.js'
export type { PackManifest } from './schemas/pack.js'

// Opt-in, content-free telemetry. Exported so wrappers (@plur-ai/mcp,
// @plur-ai/claw) reuse one implementation instead of vendoring copies.
export { getCounters, readOrCreateInstallId, recordEvent, resetCounters, type CounterEvent, type CounterSnapshot, type CountersOpts } from './telemetry-counters.js'
export { buildHeartbeatPayload, flushIfNeeded, registerFlushOnExit, sendHeartbeat, type FlushOpts, type HeartbeatPayload } from './telemetry-flush.js'
export { isTelemetryEnabled, resolveTelemetry, type TelemetryResolution, type TelemetrySource, type TelemetryState } from './telemetry.js'
// Failed-recall miss signal (opt-in, content-free).
export {
  buildMissSignalPayload, classifyMiss, DEFAULT_MISS_SCORE_THRESHOLD, emitMissSignal, fingerprintQuery, type MissReason,
  type MissSignalInput,
  type MissSignalOpts,
  type MissSignalPayload,
} from './telemetry-miss-signal.js'

/**
 * Engine primitives — the retrieval and mutation rules, without the file-backed
 * single-user machinery that wraps them in `Plur`.
 */
export { rrfMergeEngrams, type HybridRecallTimings, type HybridSearchResult } from './hybrid-search.js'
export {
  applyFeedbackSignal, NEGATIVE_STRENGTH_DELTA, nextCommitment,
  POSITIVE_STRENGTH_DELTA, type ApplyFeedbackOptions, type FeedbackSignal, type FeedbackSource,
} from './feedback.js'
export { BREAKER_COOLDOWN_MS, BREAKER_FAILURE_THRESHOLD, BREAKER_HALF_OPEN_AFTER_MS, BUDGET_TICK_MS, buildRecallRemoteReport, claimHookDegradationLines, DEFAULT_RECALL_DEADLINE_MS, DEFAULT_REMOTE_RECALL_TIMEOUT_MS, WARM_REMOTE_RECALL_TIMEOUT_MS, doctorRemoteRemediation, HOOK_HEADER_REPEAT_MS, hookRemoteHeaderLine, isRemoteRecallDisabled, MAX_REMOTE_QUERY_CHARS, MAX_REMOTE_RESPONSE_BYTES, MAX_STARVATION_CREDIT_MS, mcpRemoteWarningLine, PROBE_CLEARABLE_STATES, readRemoteHealth, RECALL_BOOKKEEPING_LOCK_WAIT_MS, REMOTE_STATUS_TTL_MS, remoteHealthPath, remoteRecall, resolveRecallDeadlineMs, resolveRemoteRecallTimeoutMs, scopeOrg, startBudgetTimer, UNSUPPORTED_TTL_MS, type BudgetExpiry, type HostRecallOutcome, type RecallRemoteHostReport, type RecallRemoteSkip, type RecallRemoteReport, type RemoteHostState, type RemoteRecallHost, type RemoteRecallOptions, type RemoteRecallResult, type RemoteStoreStatusEntry } from './remote-recall.js'
export { CLIENT_HEADER, isRequestTrigger, REQUEST_TRIGGER_HEADER, REQUEST_TRIGGERS, requestTriggerHeaders, type RequestTrigger } from './request-trigger.js'
export { AUTO_FEEDBACK_MIN_CONFIDENCE, detectInjectionSignal, rateInjectedEngrams, type InjectionSignal, type InjectionSignalResult, type RatedEngram } from './injection-signal.js'
export { decodeJwtExpiry, decodeJwtPayload, type JwtExpiry } from './jwt.js'
export { containsToken, redactToken, redactTokenDeep, tokenForms } from './redact-token.js'
// Device sign-in (RFC 8628), shared by `plur login` and `plur-mcp desktop` (#1979).
export {
  normaliseHost, readJson, fetchMe, personalScopeOf, requestDeviceCode, pollForToken, startDeviceSignIn, finishDeviceSignIn, deviceSignIn, openUrl, urlOpener,
  DEVICE_CLIENT_ID, DEVICE_KEY_RE,
  type FetchFn, type SleepFn, type MeAnswer, type DeviceCodeResponse, type TokenResponse, type DeviceSignInOptions, type DeviceSignInResult, type DeviceSignInStart,
} from './device-sign-in.js'
export { deviceName, isWslRelease, DEVICE_NAME_MAX } from './device-name.js'
export { normalizeEndpointUrl } from './store/remote-store.js'

export * from './types.js'

export { acceptDiscoveredScopes, foldStoresIntoServerEntry, legacyScopeEntries, servedScopes, PersonalScopeTakenError, SignInHeldError } from './server-discovery.js'
export type { AcceptedDiscovery, DiscoveryStatus, FoldKeptReason, FoldReport, ScopeHolder, ScopeRejection } from './server-discovery.js'
export type { WriteCheckResult } from './store/remote-store.js'

export {
  FileProvenanceStore,
  MemoryProvenanceStore,
  provenanceMode, type ProvenanceMode, type ProvenanceStore,
} from './provenance-store.js'

export {
  assertDomainFields, buildPackProvenanceRecord, buildProvenanceRecord, LICENSE_SOURCES, renderProvenanceSummary, serializeProvenanceRecord,
  summariseProvenance, type DomainExtension, type LicenseSource, type PackProvenanceInput, type ProvenanceOptions, type ProvenanceSummary,
} from './provenance.js'
