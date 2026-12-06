import { type InjectionEventCounts } from '../history.js'
import { Plur } from '../index.js'
import { type OutboxSummary } from '../outbox-health.js'
import type { PlurConfig } from '../schemas/config.js'
import { type ScopeMetadata } from '../schemas/scope-metadata.js'
import type { AcceptedClaims, HeldServerClaims } from '../server-claims.js'
import { type DiscoveryStatus, type ScopeRejection } from '../server-discovery.js'
import { DEFAULT_REMOTE_WRITE_TIMEOUT_MS } from './helpers.js'
import type { ChangeRecord } from '../change-journal.js'
import type { EngramKind, TaskFamily, Outcome } from '../enrich.js'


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


/**
 * Last failure of a background index operation. The PGLite index refresh (and
 * the auto-embed/reembed pass that rides on it) runs in a fire-and-forget
 * promise, so failures are recorded and exposed via `lastIndexError()` /
 * `status().index_error` for CLI and MCP callers to surface. Cleared when the
 * next background pass succeeds.
 */
export interface IndexSyncError {
  /** Which background operation failed. */
  op: 'initial-sync' | 'sync-from-yaml' | 'reindex' | 'auto-embed'
  message: string
  /** ISO timestamp of when the failure was recorded. */
  at: string
}


export interface StatusResult {
  /**
   * Every non-retired engram this instance has loaded: the primary store,
   * local path stores, installed packs AND whatever rows the remote (url)
   * stores have cached in this process. The remote part is 0 until something
   * warms those caches, so this number can change within one process.
   * Use `local_engram_count` for a stable count of what is on this machine.
   */
  engram_count: number
  /**
   * The engrams on this machine: primary store, local path stores and
   * installed packs — `engram_count` without the remote stores' cached rows.
   * Does not depend on whether the remote caches are warm.
   * Computed after the same `domain` / `created_after` filters as `engram_count`.
   */
  local_engram_count: number
  /**
   * Rows the remote (url) stores have cached in this process. 0 until the
   * caches are warmed (session_start, warmRemoteCaches).
   * Computed after the same `domain` / `created_after` filters as `engram_count`,
   * so `local_engram_count + remote_cached_engram_count === engram_count`.
   */
  remote_cached_engram_count: number
  episode_count: number
  pack_count: number
  storage_root: string
  config: PlurConfig
  /**
   * The identity this instance records as `attribution.asserted_by` on every
   * engram it writes (`provenance.identity` in config.yaml). Surfaced so users
   * can see why engrams are attributed as they are.
   * `agent:unidentified` when none is configured.
   */
  provenance_identity: string

  locked_count?: number
  tension_count?: number
  versioned_engram_count?: number
  outbox_count?: number
  /** Queued writes a retry cannot deliver (401/403/404/422, refusal, no store). */
  outbox_needs_action?: number
  /** Present when `outbox_needs_action` > 0: one row per scope and reason, with its next step. */
  outbox_attention?: OutboxSummary['scopes']
  /** Queued writes held on this machine for a stated reason, e.g. a push claim
   *  that could not be recorded. Present only when there are some. */
  outbox_held?: OutboxSummary['held']
  /** Set when outbox.yaml does not parse: why. Its queued writes are not counted above. */
  outbox_file_problem?: string
  /** Present when the most recent background index pass failed. */
  index_error?: IndexSyncError
  /** Injection-provenance event/label counts. */
  history_events?: InjectionEventCounts
  /**
   * Artifacts `status()` could not read, by name (`packs`, `episodes`, `tensions`) →
   * the loader's message with repair instructions. `status()` must REPORT a broken
   * artifact rather than throw, since MCP `session_start` awaits it.
   */
  store_errors?: Record<string, string>
  /** What team servers claim beyond what the owner accepted at sign-in; absent when nothing. */
  held_server_claims?: HeldServerClaims[]
  /** @deprecated Use `store_errors.packs`. Kept so existing readers still work. */
  pack_registry_error?: string
  /**
   * Spreading-activation association edges dropped since process start, by reason.
   * Accumulates across all `inject()` calls in this process — resets on restart.
   * `dropped_unresolvable`: target id absent from local engramMap (remote-only or
   * deleted engram). `dropped_retired`: target found but not active. Absent when
   * both counts are zero.
   */
  spread_drops?: { dropped_unresolvable: number; dropped_retired: number }
}


/**
 * One row of `listStores` / `listStoresAsync`. The primary local store plus
 * each configured `stores` entry. `description`/`covers` are present only when
 * the entry declares self-describing scope metadata.
 */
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


/**
 * Per-URL result of scope discovery against an enterprise server's `/api/v1/me`.
 * `unregistered` is the actionable set: scopes the token is authorized for but
 * that aren't yet in local config.
 */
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
  /**
   * Server-authoritative scope metadata for the authorized scopes, when the
   * remote serves it via `/api/v1/me` (`scope_metadata`). Each entry is a
   * validated {@link ScopeMetadata}. Empty when the server declares no
   * metadata; discovery still works, just without descriptions.
   */
  metadata: ScopeMetadata[]
  /** Present when `ok` is false. */
  error?: string
}


/**
 * Result of {@link Plur.refreshServerScopes} for one server entry.
 * `applied` is true when the answer replaced the cached `scopes` list.
 */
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


/**
 * Health of one configured remote endpoint. Combines a live `/me`
 * probe with a local JWT-expiry read so callers can distinguish "auth
 * expired" (actionable: reauth) from "unreachable" (network), and warn
 * before a token expires rather than after.
 */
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
  /**
   * Set when the token comes from a `token_env` variable that is unset where
   * PLUR runs: the variable's name. No request was sent;
   * the fix is to set the variable, not to re-authenticate.
   */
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
  /**
   * After a successful REMOTE push, keep the local source engram active
   * instead of retiring it. Default false: the source is soft-retired with a
   * `superseded_by` link to the server copy, so it stops injecting and its
   * content hash cannot resurrect it (`_hashDedup` only matches active rows).
   * Ignored for local (in-place) rescopes — those move the row, nothing to keep.
   */
  keep_local?: boolean
  /** The owner confirmed moving a locked memory; see locked.ts. Without it one is refused (`refused_locked`). */
  ownerConfirmed?: boolean
  /** Report what WOULD happen without mutating anything, local or remote. */
  dry_run?: boolean
  /**
   * Send a row whose stored visibility is `private` to a REMOTE target.
   * Default false: such a row is refused, because stored `private` is either
   * the user's own mark or the default an earlier version wrote on every row,
   * and nothing tells the two apart. With true, the copy that is pushed (and a
   * kept local original) no longer carries the private mark. Ignored for
   * local targets, where nothing leaves this machine.
   */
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
  /**
   * 'rescoped'  — moved (or, with dry_run, would move).
   * 'deduped'   — an identical engram (content-hash + scope match) already
   *               exists at the target: idempotent success, nothing pushed;
   *               the source is still retired per keep_local.
   * 'noop'      — source already carries the target scope.
   * 'error'     — nothing was changed for this id; see `error`.
   */
  status: 'rescoped' | 'deduped' | 'noop' | 'error'
  /** Which path handled it: push to a configured remote store, or in-place scope rewrite. */
  action?: 'remote_push' | 'local_rewrite'
  from_scope?: string
  to_scope?: string
  /**
   * Where the engram lives after the rescope: the SERVER-assigned id for a
   * remote push, the unchanged id for a local rewrite, or the pre-existing
   * target engram's id on a dedup hit.
   */
  new_id?: string
  /** True when the local source stayed active (keep_local remote push). */
  kept_local?: boolean
  /** Echoed when options.dry_run was set — nothing was mutated. */
  dry_run?: boolean
  /** The error is the stored-private refusal: `include_private` sends it. */
  refused_private?: true
  /** Refused because the memory is locked and the owner has not confirmed the move. */
  refused_locked?: true
  /**
   * Set when the source carried a PENDING outbox delivery that the rescope
   * cancelled.
   *
   * A failed remote write queues the engram with `structured_data._outbox`
   * naming the target url + scope. Leaving that entry in place would deliver
   * the engram to the store the user moved it away from once that store
   * recovers. Reported so the caller can tell a rescope that cancelled a
   * queued delivery from one that did not.
   */
  cancelled_outbox?: { target_url: string; target_scope: string }
  error?: string
}


/**
 * Where a learn result went. `remote`: a url store accepted it.
 * `outbox`: it is saved here and queued for a url store (the push is deferred,
 * or failed and will be retried). `local`: it exists on this machine only.
 */
export type LearnDelivery = 'remote' | 'outbox' | 'local'


/**
 * Why an engram went to the outbox instead of the server.
 * `auth_rejected`: the store answered 401/403 — the token is expired, revoked
 * or lacks rights, and retrying will not help until a person fixes it.
 * `unreachable`: no answer (network error or the caller's deadline passed).
 * `server_error`: the store answered with another error status.
 * `no_store`: no writable url store is registered for the scope.
 * `waiting`: it corrects a write that has not reached the server yet.
 * `not_sent`: the request could not be built here (a malformed key or address).
 */
export type OutboxReasonCode = 'auth_rejected' | 'unreachable' | 'server_error' | 'no_store' | 'token_env_unset' | 'not_sent' | 'waiting'


/** Options for {@link Plur.learnRouted}. */
export interface LearnRoutedOptions {
  /**
   * Deadline for the server request, in ms. When it passes, the engram is
   * saved locally and queued in the outbox — the save never fails because a
   * server is slow. Local work is never raced. Unset:
   * {@link DEFAULT_REMOTE_WRITE_TIMEOUT_MS}.
   */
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
