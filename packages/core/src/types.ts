import type { Readers } from './readers.js'
import type { Requester } from './serve-rule.js'
import type { RemoteOnlyStatus } from './remote-only.js'
import type { Engram, Epistemic, MeasuredUnder, Verticals } from './schemas/engram.js'
import type { InjectionSource } from './history.js'
import type { RequestTrigger } from './request-trigger.js'
import type { RecallRemoteReport } from './remote-recall.js'
import type { LearnStructuredData } from './enrich.js'
import type { LearnCompleteness } from './learn-completeness.js'
export type { LearnCompleteness, LearnCompletenessTier } from './learn-completeness.js'
export type { Engram, Epistemic, EpistemicFailureCause, EpistemicStatus, KnowledgeAnchor, Association, MeasuredUnder, Verticals } from './schemas/engram.js'
export type { Episode } from './schemas/episode.js'
export type { PlurConfig } from './schemas/config.js'
export type { PackManifest } from './schemas/pack.js'

export interface UploadLocalResult {
  id: string
  /** `skipped_private`: stored visibility is `private` and `includePrivate` was omitted. */
  outcome: 'sent' | 'queued' | 'already_on_server' | 'held_for_review' | 'already_waiting_for_review' | 'demoted_secret' | 'failed' | 'skipped_private'
  new_id?: string
  error?: string
  /** Planned outcome only: no mutation or network request was made. */
  dry_run?: true
}

export interface LearnContext {
  /** Opaque values for extensions. Passed to every hook, not read or stored by core. */
  hints?: Record<string, unknown>
  type?: 'behavioral' | 'terminological' | 'procedural' | 'architectural'
  scope?: string
  domain?: string
  source?: string
  tags?: string[]
  rationale?: string
  visibility?: 'private' | 'public' | 'template'
  /** Readers allowed inside the scope; absent means everyone. The author always can. */
  readers?: Readers
  knowledge_anchors?: Array<{ path: string; relevance?: string; snippet?: string }>
  dual_coding?: { example?: string; analogy?: string }
  abstract?: string | null
  derived_from?: string | null
  /** Commitment level. Defaults to 'leaning' for new engrams. */
  commitment?: 'exploring' | 'leaning' | 'decided' | 'locked' | 'draft'
  /** Reason for locking (required when commitment='locked'). */
  locked_reason?: string
  /** Explicit memory_class override. Auto-set from type if not provided. */
  memory_class?: 'semantic' | 'episodic' | 'procedural' | 'metacognitive'
  /** Current session episode ID for episodic anchoring. */
  session_episode_id?: string
  /** Who is answerable for this engram; omit unknown fields rather than guessing. */
  attribution?: {
    asserted_by?: string
    /** Calling app or agent runtime; omitted when unknown. */
    runtime?: { name: string; version?: string }
    model?: { name: string; prompt_id?: string; prompt_version?: string; prompt_sha256?: string }
    /** Writing tool; defaults to plur-core. */
    tool?: { name: string; version?: string }
    on_behalf_of?: string
  }
  /** Claim type; omit when undetermined. */
  claim_class?: 'observed' | 'documented' | 'structural' | 'asserted' | 'inferred' | 'revised'
  /** Reuse licence; omitting applies the schema default (recorded as unchosen). */
  license?: string
  /** Session ID recorded in `sources[].session_id` (provenance only; never selects scope). */
  session_id?: string
  /** Always-load flag — bypass keyword-relevance gate during injection. */
  pinned?: boolean
  /** Pinned tier: `hard` (capped by `pinned_hard_ratio`) or `soft` (default). */
  pin_tier?: 'hard' | 'soft'
  /** Soft-tier priority, integer 1–100 (default 50). Ignored for `hard`. */
  pinned_priority?: number
  /** Writer role for pin policy: `owner` is never restricted; `agent` follows `pinning.agents`. Not persisted. */
  actor?: 'owner' | 'agent'
  /** Validity start (ISO YYYY-MM-DD); skipped before this date. */
  valid_from?: string
  /** Validity expiry (ISO YYYY-MM-DD); auto-extracted from explicit phrases in statement if omitted. */
  valid_until?: string
  /** Engram IDs replaced by this one (writes `supersedes` and best-effort local `superseded_by`; skipped by tension scan). */
  supersedes?: string[]
  /** Internal: drop locked `supersedes` targets under lock; locked memories are never superseded automatically. */
  supersedes_unless_locked?: boolean
  /** Related engram IDs written to `relations.related` on this engram only. */
  related?: string[]
  /** Conditions under which this engram does NOT apply. */
  contraindications?: string[]
  /** Measurement context for numeric or benchmark claims (omitted when absent). */
  measured_under?: MeasuredUnder
  /** Namespaced domain-vertical extension bags (Open Engram Standard v2.1). */
  verticals?: Verticals
  /** Epistemic standing of the claim (Open Engram Standard v2.1). */
  epistemic?: Epistemic
  /** Trigger conditions under which this claim or falsified result should be reconsidered (Open Engram Standard v2.1). */
  reconsider_when?: string[]
  /** Reject writes missing core richness fields (`rationale`, `claim_class`, `kind`, `domain`). Not persisted. */
  strict?: boolean
  /** Session key resolving per-session default scope from `SessionScopeRegistry`. Not persisted. */
  session?: string
  /** Per-call fallback scope when no explicit `scope` or session scope exists. Not persisted. */
  defaultScope?: string | null
  /** Fallback for `learn.reinforce_exact` when absent from config.yaml. Not persisted. */
  reinforce_exact_default?: boolean
  /** Structured memory (`body`, `kind`, optional `outcome`). `body` is indexed for recall; `_`-prefixed keys are reserved. */
  structured_data?: LearnStructuredData
}

/** Extended context for async learn with LLM dedup. */
export interface LearnAsyncContext extends LearnContext {
  llm?: LlmFunction
  budget?: RecallBudget
  caller_session_id?: string
}

export type DedupDecision = 'ADD' | 'UPDATE' | 'MERGE' | 'NOOP'

export interface DedupConfig {
  enabled?: boolean
  threshold?: number
  mode?: 'llm' | 'cosine' | 'off'
}

export interface LearnAsyncResult {
  engram: Engram
  /** Outcome (`REINFORCE` means exact normalized match reinforced `existing_id` instead of adding). */
  decision: DedupDecision | 'REINFORCE'
  existing_id?: string
  tensions?: string[]
  /** Set when a draft replacement for a locked memory was saved, but its review item failed to open. */
  review_error?: string
  /** Set when dedup suggested MERGE; learning never overwrites, so it saves a new engram linked via `relations.related`. */
  likely_duplicate_of?: {
    id: string
    checker_decision: 'UPDATE' | 'MERGE'
    note: string
  }
  /** Dedup method actually used (`hash-only` checks exact content hash only). */
  dedup?: {
    mode: 'llm' | 'cosine' | 'lexical' | 'hash-only'
    /** Closest similarity candidates when similarity ran; cosine never gates writes. */
    near_duplicates?: Array<{ id: string; score: number; statement?: string }>
  }
  /** Index in the `learnBatch` input array (undefined for single calls), since `results` omits failures. */
  input_index?: number
  /** Richness completeness assessment of the written engram. */
  completeness?: LearnCompleteness
}

/** A statement that threw in `learnBatch`, with its original array index. */
export interface LearnBatchFailure {
  index: number
  statement: string
  error: string
  /** Set when the write gate refused it: why. The statement can then hold what it was refused for. */
  refused?: string
}

export interface LearnBatchResult {
  /** Successful outcomes, in input order (excludes failed statements). */
  results: LearnAsyncResult[]
  stats: { added: number; updated: number; merged: number; noops: number; failed: number; reinforced?: number }
  /** Per-statement failures — a bad item does not abort the whole batch. */
  failures: LearnBatchFailure[]
}

/**
 * Function that calls an LLM. Model-agnostic — consumer provides this.
 * Takes a prompt, returns the LLM's text response.
 */
export type LlmFunction = (prompt: string) => Promise<string>

/** Budget constraints for bounded sub-agent expansion. */
export interface RecallBudget {
  max_tokens?: number
  max_results?: number
  ttl_seconds?: number
}

/** Project-level remote endpoint from `.plur.yaml`; overrides `config.stores` for hook dialing. */
export interface RemoteProjectConfig {
  url: string
  token?: string
  scopes?: string[]
}

export interface RecallOptions {
  /** Opaque values for extensions. Passed to every hook, not read or stored by core. */
  hints?: Record<string, unknown>
  /**
   * What triggered this read: a hook, a tool call or the command line (#1973).
   * Sent to a team server as the `X-Plur-Source` header; never stored locally.
   * Omitted: no trigger is sent, and the server counts the read as any source.
   */
  trigger?: RequestTrigger
  /** `false`: reading this does not count as use. No recency, no frequency, no miss signal. */
  track?: boolean
  /** The session this recall belongs to, for the session's receipt only. */
  session_id?: string
  scope?: string
  /** Workspace dialing context only; never an authorization or result filter. */
  context_scopes?: string[]
  /** Permitted-scope authorization allow-list: absent = unrestricted, `[]` = matches nothing (never widened), non-empty = exact membership. */
  scopes?: string[]
  domain?: string
  /** Only memories with at least one of these tags, whatever their case. */
  tags?: string[]
  limit?: number
  min_strength?: number
  /** Include superseded or tension-losing memories (default false). */
  include_replaced?: boolean
  /** Caller identity for `readers` filtering and `agent:` scopes. */
  requester?: Requester
  /** Also search saved user facts for advice queries (default: `config.user_facts`). */
  user_facts?: boolean
  /** Search mode: 'fast' (BM25, default) or 'agentic' (LLM-assisted). */
  mode?: 'fast' | 'agentic'
  /** LLM function for agentic mode. Required when mode='agentic'. */
  llm?: LlmFunction
  budget?: RecallBudget
  caller_session_id?: string
  /** Override query intent classifier; `'general'` disables intent re-ranking. */
  intentOverride?: 'entity' | 'temporal' | 'event' | 'general'
  /** Cross-encoder rerank for hybrid recall: `true` opts in, `false` skips, omitted follows `PLUR_RERANKER`. */
  rerank?: boolean
  /** Enable server-authoritative remote recall (default true; internal callers like dedup pass `false`). */
  remote?: boolean
  /** Per-call remote timeout in ms (`PLUR_REMOTE_RECALL_TIMEOUT_MS` overrides). */
  remote_timeout_ms?: number
  /** End-to-end recall deadline in ms (default 10 s; `PLUR_RECALL_DEADLINE_MS` overrides). */
  deadline_ms?: number
  /** Absolute recall deadline (epoch ms); overrides `deadline_ms`. */
  deadline_at?: number
  /** `.plur.yaml` remote endpoint for hook dialing. */
  remote_project?: RemoteProjectConfig
  /** Session key for resolving remote dialing scope when `scope` is omitted; explicit `scope` always wins. */
  session?: string
  /** Per-call fallback dialing scope when no explicit `scope` or session scope exists. */
  defaultScope?: string | null
  /** Queue post-recall reactivation bookkeeping off the response path instead of awaiting it. */
  deferReactivation?: boolean
}

/** Reason a hybrid recall or injection ran without (or with in-memory fallback for) its semantic leg. */
export type DegradedReason = 'embedding_model_missing' | 'semantic_deadline' | 'reranker_deadline' | 'store_embeddings_incomplete'

export interface InjectOptions {
  /** Opaque values for extensions. Passed to every hook, not read or stored by core. */
  hints?: Record<string, unknown>
  /**
   * What triggered this read: a hook, a tool call or the command line (#1973).
   * Sent to a team server as the `X-Plur-Source` header; never stored locally.
   * Omitted: no trigger is sent, and the server counts the read as any source.
   */
  trigger?: RequestTrigger
  /** Aborted when caller stops waiting; search finishes but nothing is recorded as injected. */
  signal?: AbortSignal
  budget?: number
  scope?: string
  /** Permitted-scope authorization allow-list (same contract as {@link RecallOptions.scopes}). */
  scopes?: string[]
  /** See {@link RecallOptions.requester}. */
  requester?: Requester
  boost_recent?: boolean
  /** Force a query intent for routing; omitted → classifier decides. */
  intentOverride?: 'entity' | 'temporal' | 'event' | 'general'
  /** Cross-encoder rerank stage: true=opt in, false=skip, omitted=respect PLUR_RERANKER. */
  rerank?: boolean
  /** Session ID (from plur_session_start) recorded on the co_injection provenance event. */
  session_id?: string
  /** Session key for remote dialing scope when distinct from `session_id` (provenance). */
  dial_session?: string
  /** Per-call fallback dialing scope when no explicit `scope` or session scope exists. */
  defaultScope?: string | null
  /** `start`: first injection of a session (triggers extension `sessionStart` hooks). */
  session_event?: 'start'
  /** Which surface asked for this injection. Recorded on the co_injection event. */
  source?: InjectionSource
  /** Remote recall leg for `injectHybrid` (default true). BM25-only `inject()` never dials regardless of this flag. */
  remote?: boolean
  /** Per-call remote budget in ms — see {@link RecallOptions.remote_timeout_ms}. */
  remote_timeout_ms?: number
  /** End-to-end deadline for `injectHybrid` — see {@link RecallOptions.deadline_ms}. */
  deadline_ms?: number
  /** Absolute form — see {@link RecallOptions.deadline_at}. */
  deadline_at?: number
  /** Deadline (epoch ms) applied only to best-effort injection counter writes, not the search. */
  bookkeeping_deadline_at?: number
  /** `.plur.yaml` remote endpoint (hook path org context). */
  remote_project?: RemoteProjectConfig
  /** Include the always-on pinned slot (default true; pass false when pins are already in context). */
  include_pinned?: boolean
  /** Selection mode (`unified` only; legacy mode was removed in 0.26). */
  mode?: 'unified'
  /** Unified mode: rewrite lexical query (default true, except false for `source: 'hook'` unless enabled). */
  query_rewrite?: boolean
  /** Session context appended to the local search query (`buildInjectionQuery`); remote leg receives task alone. */
  query_context?: string[]
}

/** Per-injection relevance signals. See `RelevanceSignals` in inject-unified.ts. */
export type InjectionRelevance = import('./inject-unified.js').RelevanceSignals

export interface InjectionResult {
  directives: string
  constraints: string
  consider: string
  count: number
  tokens_used: number
  injected_ids: string[]
  /** Injection ID to pass with `feedback`'s `injectionId`. */
  injection_id: string
  /** What extensions returned and did. Absent when none did anything. */
  extensions?: import('./extensions/types.js').ExtensionsResult
  /** Per-pack engram counts (`__personal__` for primary store), when count > 0. */
  injected_packs?: Record<string, number>
  /** Unresolved tension warnings for injected engrams. */
  warnings?: string[]
  /** Retrieval legs used by `injectHybrid` (`hybrid`, `hybrid-degraded`, or `bm25-only`). */
  mode?: 'hybrid' | 'hybrid-degraded' | 'bm25-only'
  embedder_error?: string
  /** Set by `injectHybrid` when it ran without its semantic leg: why. */
  degraded_reason?: DegradedReason
  /** Remote leg report for this `injectHybrid` call. */
  remote?: RecallRemoteReport
  /** False when a dialed host failed or the semantic leg hit the deadline. */
  results_complete?: boolean
  /** Remote-only folder status: when `served` is false, no memory is returned and the personal store is never used instead. */
  remote_only?: RemoteOnlyStatus
  /** Pins in `injected_ids` that loaded via the always-on slot rather than task relevance. */
  always_on_ids?: string[]
  /** Pinned engrams omitted due to capacity caps; absent when none were omitted. */
  omitted_pinned?: Array<{ id: string; cost: number; reason: 'pinned-sub-budget' | 'total-budget' | 'hard-tier-cap' | 'soft-tier-budget' }>
  /** The query this injection searched with, exactly, when `query_context` extended it. */
  query?: string
  /** Which selection built the block (`unified`). */
  selection?: 'unified'
  /** Whether the always-on slot was offered (`include_pinned`). */
  pins_included?: boolean
  /** The pinned share of the budget in tokens, when pins were offered. */
  pinned_share_tokens?: number
  /** Unified mode only: the relevance signals of this injection's ranking. */
  relevance?: InjectionRelevance
  /** Unified mode only: the general task list's engram ids, in recall's rank order (pins and the prohibition slice not included). */
  task_ids?: string[]
}

export interface CaptureContext {
  agent?: string
  channel?: string
  session_id?: string
  tags?: string[]
}

export interface TimelineQuery {
  since?: Date
  until?: Date
  agent?: string
  channel?: string
  search?: string
}
