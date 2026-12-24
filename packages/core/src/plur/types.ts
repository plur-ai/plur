import { type InjectionEventCounts } from '../history.js'
import type { Plur } from '../index.js'
import { type OutboxSummary } from '../outbox-health.js'
import type { PlurConfig } from '../schemas/config.js'
import { type StoreUpkeep } from '../store-upkeep.js'
import { type ScopeMetadata } from '../schemas/scope-metadata.js'
import type { AcceptedClaims, HeldServerClaims } from '../server-claims.js'
import { type DiscoveryStatus, type ScopeRejection } from '../server-discovery.js'
import { DEFAULT_REMOTE_WRITE_TIMEOUT_MS } from './helpers.js'
import type { ChangeRecord } from '../change-journal.js'
import type { EngramKind, TaskFamily, Outcome } from '../enrich.js'
import type { PinActor } from '../pin-policy.js'
import type { RerankerEvalResult } from '../reranker-eval.js'
import type { RerankerName } from '../rerankers/index.js'
import type { Engram } from '../schemas/engram.js'
import type { Episode } from '../schemas/episode.js'
import type { FoldReport, ScopeHolder } from '../server-discovery.js'


export interface IngestOptions {
  source?: string
  extract_only?: boolean
  scope?: string
  domain?: string
  /** Visibility of every saved candidate, as on `learn`. */
  visibility?: 'private' | 'public' | 'template'
}


export interface IngestCandidate {
  statement: string
  type: 'behavioral' | 'architectural' | 'procedural'
  source?: string
}


/** Last failure of a background index or auto-embed pass, cleared on next success. */
export interface IndexSyncError {
  /** Which background operation failed. */
  op: 'initial-sync' | 'sync-from-yaml' | 'reindex' | 'auto-embed'
  message: string
  /** ISO timestamp of when the failure was recorded. */
  at: string
}


export interface StatusResult {
  /** Active local engrams (primary store, local path stores, and packs; excludes remote caches). */
  engram_count: number
  /** Alias for `engram_count`. */
  local_engram_count: number
  /** Remote-store rows cached in this process (excludes `engram_count`). */
  remote_cached_engram_count: number
  /** Schema version, files left by interrupted processes and config problems. Absent for a store that is not a YAML file. */
  upkeep?: StoreUpkeep
  episode_count: number
  /** Packs the registry lists (#2093). */
  pack_count: number
  /** Directories under packs/ that no registry row admits: not loaded. Absent when none. */
  unregistered_pack_dirs?: string[]
  storage_root: string
  config: PlurConfig
  /** Configured `provenance.identity` recorded as `attribution.asserted_by`, or `agent:unidentified`. */
  provenance_identity: string

  locked_count?: number
  tension_count?: number
  versioned_engram_count?: number
  outbox_count?: number
  /** Queued writes a retry cannot deliver (401/403/404/422, refusal, no store). */
  outbox_needs_action?: number
  /** Present when `outbox_needs_action` > 0: one row per scope and reason, with its next step. */
  outbox_attention?: OutboxSummary['scopes']
  /** Queued writes held locally (e.g. unrecorded push claim); absent when none. */
  outbox_held?: OutboxSummary['held']
  /** Set when outbox.yaml does not parse: why. Its queued writes are not counted above. */
  outbox_file_problem?: string
  /** Present when the most recent background index pass failed. */
  index_error?: IndexSyncError
  /** Injection-provenance event/label counts. */
  history_events?: InjectionEventCounts
  /** Unreadable artifacts (`packs`, `episodes`, `tensions`) mapped to repair messages (reported rather than thrown). */
  store_errors?: Record<string, string>
  /** What team servers claim beyond what the owner accepted at sign-in; absent when nothing. */
  held_server_claims?: HeldServerClaims[]
  /** @deprecated Use `store_errors.packs`. Kept so existing readers still work. */
  pack_registry_error?: string
  /** Spreading-activation edges dropped since process start (unresolvable or retired targets); absent when zero. */
  spread_drops?: { dropped_unresolvable: number; dropped_retired: number }
}

/** Row from `listStores` / `listStoresAsync` for the primary store or a configured `stores` entry. */
export interface StoreSummary {
  path?: string
  url?: string
  scope: string
  shared: boolean
  readonly: boolean
  engram_count: number
  /** Self-describing scope description, when the entry declares it. */
  description?: string
  /** Topics/domains this scope covers, when the entry declares it. */
  covers?: string[]
}


/** Per-URL scope discovery from `/api/v1/me` (`unregistered` = authorized minus registered and dismissed). */
export interface RemoteScopeDiscovery {
  url: string
  /** True when `/me` responded; false on network error, 401, etc. */
  ok: boolean
  username?: string
  org_id?: string
  role?: string
  /** All scopes the token is authorized for (from `/me`). Empty when `ok` is false. */
  authorized: string[]
  /** Scopes already registered in local config for this URL. */
  registered: string[]
  /** Authorized minus registered minus dismissed: the scopes a user could still add. */
  unregistered: string[]
  /** Validated server-supplied {@link ScopeMetadata} from `/api/v1/me` (empty if undeclared). */
  metadata: ScopeMetadata[]
  /** Present when `ok` is false. */
  error?: string
}

/** Result of {@link Plur.refreshServerScopes} for one server entry. */
export interface ServerDiscoveryOutcome {
  url: string
  status: DiscoveryStatus
  applied: boolean
  /** The accepted list when `applied`, otherwise the cached list kept. */
  scopes: string[]
  rejected: ScopeRejection[]
  /** `pinned_scopes` the server's list does not name (they stay registered). */
  pinned_unlisted: string[]
  /** What the owner has accepted from this server (server-claims.ts), after this refresh. */
  accepted?: AcceptedClaims
  username?: string
  error?: string
}


/** Health of one remote endpoint, combining a live `/me` probe with local JWT-expiry inspection. */
export interface RemoteHealth {
  url: string
  /** All entries at this endpoint use enterprise registration; false/absent for mixed legacy credentials. */
  enterprise?: boolean
  /** Scopes registered locally for this (url, token) group (for the report). */
  scopes: string[]
  /** 'ok' = /me succeeded; 'auth_expired' = 401/403 or JWT exp passed; 'unreachable' = network/timeout/5xx. */
  status: 'ok' | 'auth_expired' | 'unreachable'
  /** The store's address or key has to be changed on this machine (plain http, a redirect); `reason` says what. */
  misconfigured?: true
  /** True only for status 'ok'. */
  ok: boolean
  /** Unset `token_env` variable name (no request sent; set the env var to fix). */
  tokenEnvUnset?: string
  /** Human-readable reason when not ok. */
  reason?: string
  /** From the token's JWT `exp` claim, if decodable (opaque keys → null). */
  tokenExpiresAt?: string
  /** Whole days until token expiry (negative if past), or null if unknown. */
  tokenExpiresInDays?: number | null
  /** JWT `sub` claim, UNVERIFIED, display only. Absent for opaque keys. */
  tokenSubject?: string
  /** JWT org claim (`orgId`/`org_id`/`org`), UNVERIFIED, display only. */
  tokenOrg?: string
  /** Server-confirmed identity from the live `/me` probe (status 'ok' only). */
  username?: string
  /** Server-confirmed org from the live `/me` probe (status 'ok' only). */
  orgId?: string
  /** Number of scopes the server reports granted to this token (status 'ok' only). */
  grantedScopes?: number
}


export type CheckResult = 'ok' | 'fail' | 'could-not-check'

export interface ServerStoreCheck {
  url: string
  checks: Array<{ name: 'reachable' | 'key' | 'key-file' | 'scopes-fresh' | 'write-path' | 'queue'; result: CheckResult; detail: string }>
  ok: boolean
}


/** Outcome of registering discovered scopes for one URL. */
export interface RegisterDiscoveredResult {
  url: string
  ok: boolean
  added: string[]
  already_registered: string[]
  /** Scopes refused auto-registration: personal-family scopes a `/me` returned,
   *  scopes whose addStore threw, and dismissed scopes. */
  skipped: string[]
  error?: string
}


/** Options for {@link Plur.rescope}. */
export interface RescopeOptions {
  /** Keep local source active after a remote push instead of soft-retiring it (default false; ignored for local moves). */
  keep_local?: boolean
  /** The owner confirmed moving a locked memory; without it, locked moves are refused (`refused_locked`). */
  ownerConfirmed?: boolean
  /** Report planned changes without mutating local or remote state. */
  dry_run?: boolean
  /** Allow pushing a `private` row to a remote target (default false: is refused even in dry run; ignored for local targets). */
  include_private?: boolean
}


/** One proposed move in a rescope plan. */
export interface RescopePlanItem {
  id: string
  from_scope: 'global'
  to_scope: string
  /** `local`: applied through the journal. `remote`: a team server holds the target — apply refuses it. `invalid`: the target is not a valid rescope target now. */
  route: 'local' | 'remote' | 'invalid'
  confidence: number
  reason: string
  domain?: string
  /** Preview for the reader, at most 120 characters. */
  statement: string
}

/** A rescope plan: `plur rescope --plan` writes it, `--apply` reads it. */
export interface RescopePlan {
  version: 1
  kind: 'plur.rescope-plan'
  created_at: string
  /** Active global engrams in the local primary store that were routed. */
  considered: number
  items: RescopePlanItem[]
  /** Engrams the router could not place: they stay global. */
  unmapped: { count: number; ids: string[] }
}

export interface RescopeApplyResult {
  /** The journalled change, or null when nothing applied. */
  change: ChangeRecord | null
  applied: Array<{ id: string; from_scope: string; to_scope: string }>
  refused: Array<{ id: string; to_scope: string; reason: string }>
}

/** One labelled engram in an enrichment plan. */
export interface EnrichPlanItem {
  id: string
  /** Hash of the statement at plan time; apply skips the row if it changed. */
  statement_hash: string
  kind: EngramKind
  task_family: TaskFamily
  outcome: Outcome | null
  applies_when: string | null
  statement: string
}

export interface EnrichPlan {
  version: 1
  kind: 'plur.enrich-plan'
  created_at: string
  enricher: { model: string; version: string }
  items: EnrichPlanItem[]
  skipped: { already_enriched: number; unlabelled: number }
}

export interface EnrichApplyResult {
  change: ChangeRecord | null
  applied: Array<{ id: string; kind: string }>
  skipped: Array<{ id: string; reason: string }>
}

/** Per-engram outcome of {@link Plur.rescope}. */
export interface RescopeResult {
  /** Source engram id the caller passed. */
  id: string
  /** `rescoped` = moved; `deduped` = identical content already at target (idempotent, not pushed); `noop` = already in scope; `error` = unchanged. */
  status: 'rescoped' | 'deduped' | 'noop' | 'error'
  /** Which path handled it: push to a configured remote store, or in-place scope rewrite. */
  action?: 'remote_push' | 'local_rewrite'
  from_scope?: string
  to_scope?: string
  /** Post-move ID (server ID on remote push, existing ID on dedup, or original ID on local rewrite). */
  new_id?: string
  /** True when the local source stayed active (keep_local remote push). */
  kept_local?: boolean
  /** Echoed when options.dry_run was set — nothing was mutated. */
  dry_run?: boolean
  /** With `error`: the server's answer was lost, so a copy may be there. Running the move again settles it. */
  outcome_unknown?: true
  /** The error is the stored-private refusal: `include_private` sends it. */
  refused_private?: true
  /** Refused because the memory is locked and the owner has not confirmed the move. */
  refused_locked?: true
  /** Set when rescoping cancelled a pending outbox delivery to the old target. */
  cancelled_outbox?: { target_url: string; target_scope: string }
  error?: string
}

/** Where a learn write went: `remote` (accepted by server), `outbox` (queued locally), or `local`. */
export type LearnDelivery = 'remote' | 'outbox' | 'local'

/** Reason a write was queued in the outbox (`auth_rejected`, `unreachable`, `server_error`, `no_store`, `token_env_unset`, `not_sent`, `waiting`). */
export type OutboxReasonCode = 'auth_rejected' | 'unreachable' | 'server_error' | 'no_store' | 'token_env_unset' | 'not_sent' | 'waiting'

/** Options for {@link Plur.learnRouted}. */
export interface LearnRoutedOptions {
  /** Server request deadline in ms (default {@link DEFAULT_REMOTE_WRITE_TIMEOUT_MS}); on timeout it queues locally and never fails or races local work. */
  remoteTimeoutMs?: number
  /** The owner confirmed that this memory replaces a locked one; see locked.ts. */
  ownerConfirmed?: boolean
}


/** What {@link Plur.forget} and {@link Plur.feedback} did not refuse but want said. */
export interface MutationOutcome {
  /** Plain-language warnings, e.g. a remote whose token was rejected during the collision probe. */
  warnings: string[]
}


/** A dedup supersede target held in a writable secondary store. */
  export interface SecondarySupersede { id: string; path: string; originalId: string }


/** Per-store answer of the id-collision probe run by forget, feedback and setPinned. */
export interface CollisionProbe {
  scope: string
  url: string
  outcome: 'present' | 'absent' | 'auth_rejected' | 'unreachable'
  detail?: string
}

export interface AddStoreOptions {
  shared?: boolean
  readonly?: boolean
  url?: string
  token?: string
  overwriteScope?: boolean
  /** Env var `token` was read from; config records `token_env` instead of the raw secret. */
  tokenEnv?: string
  /** Acting caller (defaults to instance default actor) for store-registration pin policy. */
  actor?: PinActor
  /** Reject creating a new path store (code `owner_required`); already-registered paths still resolve. */
  requireConfiguredPath?: boolean
}

export interface AddStoreResult {
  status: 'added' | 'already_registered' | 'updated' | 'overwritten' | 'token_rotated'
  scope: string
  /** On `token_rotated` for a server-entry scope: every scope the new token serves. */
  token_scopes?: string[]
}

export interface RegisterEnterpriseServerOptions {
  token?: string
  tokenEnv?: string
  personalScope: string
  enterprise?: Record<string, string>
  removeStale?: boolean
  migrateLegacyPersonal?: boolean
  /** Shared scopes granted to the new key; legacy per-scope entries are folded into the server entry. */
  migrateLegacyScopes?: readonly string[]
  /** Verifies backup under the config lock before legacy migration. */
  beforeLegacyMigration?: (configPath: string) => void
  /** Rollback evidence hook delivered under the config write lock (contains secrets; do not log). */
  onConfigWrite?: (before: string | null, after: string) => void
  /** Throw {@link SignInHeldError} if config.yaml already holds a sign-in for the URL. */
  keepSignIn?: boolean
  /** Called under the config lock before removing stale entries; throwing aborts the write. */
  beforeRemove?: (configPath: string) => void
  /** Acting caller (defaults to instance default actor) for store-registration pin policy. */
  actor?: PinActor
}

export interface RegisterEnterpriseServerResult {
  status: 'added' | 'updated' | 'unchanged'
  fold: FoldReport
  removed: ScopeHolder[]
  migratedLegacy?: boolean
  migratedLegacyScopes?: string[]
}

export interface AddRemoteStoreOptions {
  url: string
  token: string
  scope: string
  /** Env var `token` was read from; config records `token_env` instead of the raw secret. */
  tokenEnv?: string
  /** Acting caller (defaults to instance default actor); see `addStore`. */
  actor?: PinActor
  shared?: boolean
  readonly?: boolean
  timeoutMs?: number
  /** Replace an existing entry holding `scope` for a different store (after `/me` verifies the token). */
  overwriteScope?: boolean
  /** Reject an unconfigured server (code `owner_required`) before contacting it. */
  requireConfiguredServer?: boolean
}

export interface AddRemoteStoreResult {
  status: 'added' | 'already_registered' | 'updated' | 'token_rotated' | 'overwritten'
  scope: string
  username?: string
  authorised: string[]
  token_scopes?: string[]
  stranded_outbox?: number
}

export interface VerifyRemoteStoreResult {
  scope: string
  username?: string
  authorised: string[]
}

export interface RemoteEndpointTokenGroup {
  url: string
  token?: string
  scopes: string[]
  tokenEnv?: string
}

export interface RemoteTokenExpiry {
  url: string
  scopes: string[]
  enterprise?: boolean
  expiresAt: string | null
  expiresInDays: number | null
  expired: boolean
}

export interface OfferableScopesResult {
  scopes: Array<{ scope: string; url: string; description?: string }>
  failures: Array<{ url: string; error?: string }>
}

export interface RegisterScopeResult {
  url: string
  status: 'added' | 'already_registered' | 'updated' | 'overwritten' | 'token_rotated'
}

export interface ExtensionCheckResult {
  extension: string
  check: string
  status: 'ok' | 'warn' | 'fail'
  detail?: string
}

export interface SaveMetaEngramsResult {
  saved: number
  skipped: number
  injection_refused?: string[]
  extension_refused?: string[]
}

export interface PinnedQuota {
  quota: number
  used: number
  free: number
  count: number
  over: boolean
  /** Pinned engrams, most-expendable first (unpin suggestion order). */
  entries: Array<{ id: string; statement: string; cost: number; net_feedback: number; last_accessed: string | null }>
  /** Set when `candidateId` names an unpinned engram: projected cost and fit. */
  candidate?: { id: string; cost: number; would_be: number; fits: boolean }
}

export interface RepairHashesResult {
  scanned: number
  stale: Array<{ id: string; statement: string }>
  missing: Array<{ id: string; statement: string }>
  unhashable: Array<{ id: string; statement: string }>
  repaired: number
}

export interface UploadCandidate {
  id: string
  scope: string
  statement: string
  proposed: string | null
  private?: true
}

export interface NearDuplicatesResult {
  mode: 'cosine' | 'lexical' | 'hash-only'
  near_duplicates?: Array<{ id: string; score: number }>
}

export interface DeliveryDetails {
  delivery: LearnDelivery
  warning?: string
  /** For `outbox`: plain-language reason it was queued and next action. */
  reason?: string
  reason_code?: OutboxReasonCode
  /** For `remote`: normalized server endpoint URL (no userinfo), when known. */
  host?: string
  /** For a write sent by this process: the server's row ID. */
  server_id?: string
  /** For `remote`: true when held by the server for admin approval. */
  held_for_review?: true
}

export interface DeliveryInfo extends DeliveryDetails {
  destination: string
  explained?: true
}

export interface RerankerSelfEvalOptions {
  /** Reranker to evaluate (default: `PLUR_RERANKER`-resolved adapter). */
  reranker?: RerankerName
  /** Max probes to sample (default 20). */
  sample?: number
  /** PRNG seed (default 1337). */
  seed?: number
  /** Re-run even when a fresh cached verdict exists. */
  force?: boolean
}

export interface RerankerSelfEvalResult {
  result: RerankerEvalResult
  cached: boolean
}

export interface RerankerEvalStatus {
  result: RerankerEvalResult
  stale: boolean
}

export interface ReportFailureResult {
  engram: Engram
  episode: Episode
  evolved: boolean
  blocked?: boolean
}

export interface TensionsConfig {
  temporal_domains: string[]
  snapshot_pairs: 'skip' | 'floor'
  measured_under_pairs: 'skip' | 'floor'
  temporal_discount: boolean
}

export interface ReinforcementInfo {
  decision: 'REINFORCE'
  existing_id: string
  existing_statement: string
  swallowed: string
}

export interface SourceEntry {
  scope: string
  session_id: string | null
  stored_at: string
}
