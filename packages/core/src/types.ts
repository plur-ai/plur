import type { Readers } from './readers.js'
import type { Requester } from './serve-rule.js'
import type { RemoteOnlyStatus } from './remote-only.js'
import type { Engram, MeasuredUnder } from './schemas/engram.js'
import type { InjectionSource } from './history.js'
import type { RecallRemoteReport } from './remote-recall.js'
import type { LearnStructuredData } from './enrich.js'
export type { Engram, KnowledgeAnchor, Association, MeasuredUnder } from './schemas/engram.js'
export type { Episode } from './schemas/episode.js'
export type { PlurConfig } from './schemas/config.js'
export type { PackManifest } from './schemas/pack.js'

export interface UploadLocalResult {
  id: string
  /**
   * `skipped_private`: the row's stored visibility is `private` (marked by the
   * user, or written by a version that defaulted it) and the call did not pass
   * `includePrivate`. Nothing was sent, queued or changed.
   */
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
  /**
   * Who may read it inside its scope; absent means everyone. The author always
   * can. A filter on this machine, not a lock, and it keeps the memory here.
   */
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
  /**
   * Who is answerable for this engram. Every field optional. A caller
   * that does not know a value omits it rather than guessing — a record with no
   * agent is valid, a record with a guessed agent is worse than one with none.
   */
  attribution?: {
    asserted_by?: string
    /** Calling app or agent runtime; omitted when unknown. */
    runtime?: { name: string; version?: string }
    model?: { name: string; prompt_id?: string; prompt_version?: string; prompt_sha256?: string }
    /** Writing tool; defaults to plur-core. */
    tool?: { name: string; version?: string }
    on_behalf_of?: string
  }
  /**
   * What kind of claim this is: observed, documented, structural,
   * asserted, inferred or revised. Omitted when it cannot be determined.
   */
  claim_class?: 'observed' | 'documented' | 'structural' | 'asserted' | 'inferred' | 'revised'
  /**
   * Which licence governs reuse of this engram's content.
   *
   * Omit it and the schema default applies. That default is not a decision
   * anybody made, and a provenance record says so rather than presenting it
   * beside recorded facts, so a caller who cares about reuse terms has to
   * say which ones.
   */
  license?: string
  /**
   * The session that produced this write, recorded in `sources[].session_id`.
   * Provenance only: it never selects a scope. `session` below picks
   * the per-session default scope and may hold an internal registry key or
   * `NO_SESSION`, neither of which is a session anybody could look up, so the
   * two stay separate fields.
   */
  session_id?: string
  /** Always-load flag — bypass keyword-relevance gate during injection. */
  pinned?: boolean
  /**
   * Tier within the pinned budget (pinned two-tier model). "hard": a sub-cap
   * inside the pinned quota (`injection.pinned_hard_ratio` of it, default 0.5);
   * the write is rejected if it would grow the hard tier past that cap.
   * "soft": gets what the hard tier leaves. Default: "soft".
   */
  pin_tier?: 'hard' | 'soft'
  /**
   * Soft-tier priority, an integer 1–100 (default 50); anything else is
   * rejected. Higher is selected first within an origin. Ignored for
   * pin_tier="hard".
   */
  pinned_priority?: number
  /**
   * Who is writing: `owner` (a person at the CLI) is never
   * restricted; `agent` and an absent actor follow `pinning.agents`. Only
   * consulted when the write would pin. Never persisted; defaults to the
   * instance's actor (`new Plur({ actor })` / `setDefaultActor`).
   */
  actor?: 'owner' | 'agent'
  /**
   * Start of the knowledge's validity window (ISO YYYY-MM-DD). Stored in
   * `temporal.valid_from`; inject/recall skip the engram before this date.
   */
  valid_from?: string
  /**
   * Expiry of the knowledge (ISO YYYY-MM-DD). Stored in
   * `temporal.valid_until`; inject/recall skip the engram after this date.
   * When omitted, an explicit expiry phrase in the statement ("valid until
   * 31 May 2026", "expires 2026-12-01") is auto-extracted — the parsed date
   * is echoed back via `structured_data._expiry_extracted`, never guessed.
   */
  valid_until?: string
  /**
   * IDs of engrams this one intentionally replaces. Writes
   * `relations.supersedes` on the new engram and the reverse
   * `relations.superseded_by` edge on each target found in the local
   * primary store (best-effort -- remote-store targets are not patched).
   * Supersedes-linked pairs are skipped by the tension scanner: an
   * intentional update is not a contradiction.
   */
  supersedes?: string[]
  /**
   * Internal (used by the duplicate checker's supersede): drop any
   * `supersedes` target that is locked at write time, checked under the
   * store lock. A locked memory is never superseded automatically; the
   * caller reads `relations.supersedes` on the returned engram to see
   * whether the supersede applied, and sends the pair to review if not.
   */
  supersedes_unless_locked?: boolean
  /**
   * IDs of engrams this one is related to. Written to `relations.related` on
   * the new engram only; the targets are not modified. Batch learning uses it
   * to link an item to the memory the duplicate checker said it resembles,
   * because batch learning never overwrites an existing memory.
   */
  related?: string[]
  /**
   * Measurement context for numeric or benchmark-derived claims.
   * Records model, source_type, hardware, dataset, and/or date under which
   * the asserted value was measured. When omitted, the field is absent from
   * the stored engram (not null). See MeasuredUnderSchema for field details.
   */
  measured_under?: MeasuredUnder
  /**
   * Session key this write belongs to.
   *
   * Resolves the session default scope from the per-session registry instead of
   * the process-wide slot. Supply it whenever one `Plur` instance serves more
   * than one session concurrently — without it, `setSessionScope()` is a single
   * shared field and one session's scope silently becomes another's (see
   * `session-scopes.ts`). Never persisted on the engram; it selects a scope, it
   * is not part of one. The session recorded in provenance is `session_id`.
   */
  session?: string
  /**
   * Per-call default scope (e.g. an MCP workspace folder scope) used when no
   * explicit `scope` is passed and the resolved session has no scope of its
   * own. Outranks the process-wide slot without writing to `SessionScopeRegistry`.
   * Never persisted on the engram.
   */
  defaultScope?: string | null
  /**
   * Write-time reinforcement default for this caller. Used only
   * when `learn.reinforce_exact` is absent from config.yaml: the config always
   * decides when it says something. The MCP server passes `true` (one constant,
   * `MCP_REINFORCE_EXACT_DEFAULT`); core's own default is off. Never persisted.
   */
  reinforce_exact_default?: boolean
  /**
   * The structured form of the memory: `body` (when to apply,
   * what to do, why, pitfalls, anchors — about 300 tokens at most), `kind`
   * (rule, tool, fact, preference, experience, failure_lesson) and `outcome`
   * when the source states one. Stored in `structured_data`; the body is
   * indexed for recall. Any other key is refused (`_`-prefixed keys are
   * PLUR's own bookkeeping). A stated kind sets `memory_class` when none is
   * given.
   */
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
  /**
   * What happened. `REINFORCE`: the statement equalled an
   * existing engram's after normalising case, whitespace and punctuation, and
   * `learn.reinforce_exact` is on, so that engram (`existing_id`) was
   * reinforced and nothing new was written.
   */
  decision: DedupDecision | 'REINFORCE'
  existing_id?: string
  tensions?: string[]
  /**
   * Set when an UPDATE onto a locked memory saved the new statement as a draft
   * but its review item could not be opened. The draft is never
   * injected, and without the review nobody is asked about it, so this is
   * reported rather than only logged.
   */
  review_error?: string
  /**
   * Present when the duplicate checker answered MERGE. Learning never
   * overwrites (single and batch saves alike): the item was saved as its own
   * memory (decision 'ADD') and linked to the existing one through
   * `relations.related`. `checker_decision` is what the checker suggested;
   * nothing was changed on the existing memory. (An UPDATE answer supersedes
   * instead and is reported as decision 'UPDATE'.)
   */
  likely_duplicate_of?: {
    id: string
    checker_decision: 'UPDATE' | 'MERGE'
    note: string
  }
  /**
   * What the dedup pass was actually able to do, and what it saw, so a write
   * that was only hash-checked is not reported like one that was semantically
   * checked.
   *
   *  - 'llm'       — an LLM judged it
   *  - 'cosine'    — local embeddings judged it, no API call
   *  - 'lexical' — no model: scored by shared words (1 the same words, 0 none)
   *  - 'hash-only' — neither was available; only exact content-hash ran, so an
   *                  ADD here means "not identical", NOT "not a duplicate"
   */
  dedup?: {
    mode: 'llm' | 'cosine' | 'lexical' | 'hash-only'
    /**
     * Closest candidates and their scores — present whenever similarity ran.
     *
     * `statement` carries a preview of the neighbour's own text, so reading
     * the neighbour before writing costs no extra round-trip. Cosine never
     * gates a write.
     */
    near_duplicates?: Array<{ id: string; score: number; statement?: string }>
  }
  /**
   * Position of this result's statement in the original learnBatch input
   * array. `results` is compacted (failed statements are absent), so callers
   * must NOT assume `results[i]` corresponds to `inputs[i]` — read `input_index`
   * to map a result back to its input. Undefined for a single (non-batch)
   * learnAsync call, where there is no input array to index into.
   */
  input_index?: number
}

/**
 * A single statement that threw while being processed by learnBatch. Carrying
 * the original array index lets callers correlate the failure back to their
 * input; `results` only holds the statements that succeeded.
 */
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

/**
 * Project-level remote endpoint from `.plur.yaml`. Its presence IS the
 * org context for dialing on the hook path: the project explicitly names this
 * host as part of the current work, so it is dialed even when the org-affinity
 * heuristic alone would not implicate it. Project config wins over
 * `config.stores` for the hook path (matching-URL group dials with the
 * project's token when one is supplied).
 */
export interface RemoteProjectConfig {
  url: string
  token?: string
  scopes?: string[]
}

export interface RecallOptions {
  /** Opaque values for extensions. Passed to every hook, not read or stored by core. */
  hints?: Record<string, unknown>
  /** `false`: reading this does not count as use. No recency, no frequency, no miss signal. */
  track?: boolean
  /** The session this recall belongs to, for the session's receipt only. */
  session_id?: string
  scope?: string
  /** Workspace dialing context only; never an authorization or result filter. */
  context_scopes?: string[]
  /**
   * Permitted-scope allow-list — an AUTHORIZATION filter, distinct from the
   * `scope` visibility filter (contract: `ScopeRestriction` in storage-adapter.ts).
   * Absent = unrestricted; `[]` = matches NOTHING (never widened); non-empty =
   * EXACT membership, no hierarchy expansion or personal-family pass-through.
   * Pushed into the query so `limit` counts permitted results.
   */
  scopes?: string[]
  domain?: string
  /** Only memories with at least one of these tags, whatever their case. */
  tags?: string[]
  limit?: number
  min_strength?: number
  /**
   * Also return memories that were replaced by a correction or lost a
   * confirmed contradiction. Default false: they are left out whenever the
   * memory that took their place can be given to this caller.
   */
  include_replaced?: boolean
  /**
   * Who is asking, for memories that name their readers and for agents' own
   * memories. Absent: the instance's `requester`, then the configured
   * identity. An `agent:` scope in the request also names an agent.
   */
  requester?: Requester
  /** Hybrid recall: for a question that asks for advice, also search the saved facts about the user. Default: `user_facts` in config.yaml (off). */
  user_facts?: boolean
  /** Search mode: 'fast' (BM25, default) or 'agentic' (LLM-assisted semantic search) */
  mode?: 'fast' | 'agentic'
  /** LLM function for agentic mode. Required when mode='agentic'. */
  llm?: LlmFunction
  budget?: RecallBudget
  caller_session_id?: string
  /**
   * Force a query intent for routing instead of letting the classifier
   * decide. 'general' is the neutral baseline (no re-ranking perturbation).
   */
  intentOverride?: 'entity' | 'temporal' | 'event' | 'general'
  /**
   * Cross-encoder rerank stage, applies to hybrid/semantic recall:
   *   - `true`  → opt in for this call (loads the configured reranker, or
   *     bge-reranker-v2-m3 if PLUR_RERANKER is unset/off).
   *   - `false` → skip the rerank stage even if PLUR_RERANKER is set.
   *   - omitted → respect PLUR_RERANKER (default off → zero cost).
   *
   * Two reranker tiers exist: `ms-marco-minilm-l6` (tiny, ~ms-scale
   * on CPU — hot-path candidate) and `bge-reranker-v2-m3` (quality,
   * seconds-scale on CPU — offline/batch). Select via PLUR_RERANKER.
   */
  rerank?: boolean
  /**
   * Server-authoritative remote recall leg. Default true: dials every remote
   * host implicated by the current work (see remote-recall.ts) in parallel and
   * RRF-merges. INTERNAL CALLERS MUST PASS false (learn-dedup, forget-by-search,
   * self-eval): otherwise every learn fires prompt-derived POSTs to all hosts
   * and a remote row can silently suppress a local write as a "dedup match".
   */
  remote?: boolean
  /** Per-call remote budget in ms (env PLUR_REMOTE_RECALL_TIMEOUT_MS wins).
   *  Hook path passes 1500; MCP recall defaults to 2000; session_start warm
   *  and the first remote recall of a `plur recall` process pass 5000. */
  remote_timeout_ms?: number
  /** End-to-end deadline for this recall in ms. The call returns
   *  within it with whatever is ready and reports what is missing. Default
   *  10 s; env PLUR_RECALL_DEADLINE_MS wins. */
  deadline_ms?: number
  /** The same deadline as an absolute time (epoch ms), for a caller that
   *  started its clock before calling — e.g. the MCP handler, whose own
   *  awaits (workspace resolution) count against the reply.
   *  Wins over `deadline_ms`. */
  deadline_at?: number
  /** `.plur.yaml` remote endpoint — establishes the org context for dialing
   *  on the hook path. See {@link RemoteProjectConfig}. */
  remote_project?: RemoteProjectConfig
  /**
   * Session key this recall belongs to. Used ONLY to resolve the
   * session default scope as the dialing context for the remote leg when no
   * explicit `scope` is passed: a session whose default scope names org X
   * dials org-X hosts (see `_remoteRecallHosts`). An explicit `scope` always
   * wins. Same registry key as {@link LearnContext.session} — thread the same
   * value through both when one `Plur` serves concurrent sessions.
   */
  session?: string
  /**
   * Per-call default scope used as the remote dialing context when no explicit
   * `scope` is passed and the resolved session has no scope of its own.
   * Outranks the process-wide slot without registering a synthetic session key.
   */
  defaultScope?: string | null
}

/**
 * Why a hybrid recall or injection answered without (part of) its semantic
 * leg: the model is not on disk (run `plur doctor`), the
 * semantic leg missed the recall deadline, or only the reranker did.
 * `store_embeddings_incomplete`: the primary store can search by meaning
 * itself but has not embedded every memory yet, so the recall ranked in
 * memory over the full candidate set instead (results complete, slower).
 */
export type DegradedReason = 'embedding_model_missing' | 'semantic_deadline' | 'reranker_deadline' | 'store_embeddings_incomplete'

export interface InjectOptions {
  /** Opaque values for extensions. Passed to every hook, not read or stored by core. */
  hints?: Record<string, unknown>
  /**
   * Aborted when the caller stopped waiting for this injection: the search
   * still finishes, but nothing is recorded as given, because nothing was (#1394).
   */
  signal?: AbortSignal
  budget?: number
  scope?: string
  /**
   * Permitted-scope allow-list — the AUTHORIZATION filter, same contract as
   * {@link RecallOptions.scopes}: absent = unrestricted, `[]` = matches
   * NOTHING, non-empty = exact membership with no hierarchy expansion.
   *
   * `scope` above is a VISIBILITY filter that deliberately passes the entire
   * personal family through (`local`, `global`, `user:*`, `agent:*`); a
   * multi-tenant caller needs this filter so one principal's personal engrams
   * do not land in another principal's context.
   */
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
  /**
   * The session whose default scope sets the remote dialing context, when it
   * is not `session_id`. The MCP server passes the workspace's own
   * registry key here for a read with no session default of its own, so the
   * folder's team store is dialed while `session_id` — what is recorded on
   * the co_injection event — stays the caller's real session (or none).
   * Omitted: `session_id` sets the dialing context.
   */
  dial_session?: string
  /**
   * Per-call default scope used as the remote dialing context when no explicit
   * `scope` is passed and the resolved session has no scope of its own.
   * Outranks the process-wide slot without registering a synthetic session key.
   */
  defaultScope?: string | null
  /** `start`: this is the first injection of a session, so extensions' `sessionStart` hooks take part. */
  session_event?: 'start'
  /** Which surface asked for this injection. Recorded on the co_injection event. */
  source?: InjectionSource
  /**
   * Server-authoritative remote recall leg for `injectHybrid`.
   * Default true. Same contract as {@link RecallOptions.remote}; BM25-only
   * `inject()` NEVER dials regardless of this flag.
   */
  remote?: boolean
  /** Per-call remote budget in ms — see {@link RecallOptions.remote_timeout_ms}. */
  remote_timeout_ms?: number
  /** End-to-end deadline for `injectHybrid` — see {@link RecallOptions.deadline_ms}. */
  deadline_ms?: number
  /** Absolute form — see {@link RecallOptions.deadline_at}. */
  deadline_at?: number
  /**
   * Epoch ms by which the caller needs the result, applied ONLY to the
   * best-effort injection counter (not to the search). A hook racing a
   * deadline passes it so a whole-file counter write is not started too close
   * to the deadline; the search runs on exactly as before, which the hook's
   * background embedding-cache build relies on.
   */
  bookkeeping_deadline_at?: number
  /** `.plur.yaml` remote endpoint (hook path org context) — see
   *  {@link RemoteProjectConfig}. */
  remote_project?: RemoteProjectConfig
  /**
   * Offer the always-on slot (pinned engrams) in this injection. Default true.
   * `false` when the context already holds them — the Claude Code hook passes
   * it on skill, agent and plan-mode events in a context whose pins were
   * delivered. Pins are then neither injected nor reported
   * as omitted.
   */
  include_pinned?: boolean
  /**
   * Per-call override of `injection.mode`: `legacy` is the
   * keyword-overlap selection with the constraints floor and spreading;
   * `unified` is the always-on slot plus recall's ranked list.
   */
  mode?: 'legacy' | 'unified'
  /**
   * Unified mode: rewrite the lexical query as recall does. Default true,
   * except for `source: 'hook'`, where it is off unless set here or
   * `PLUR_QUERY_REWRITE` is on.
   */
  query_rewrite?: boolean
  /**
   * Session context to extend the query with: the stored
   * session task, the project scope label, the git branch, the last user
   * turns. The local search uses the task plus these (`buildInjectionQuery`);
   * the remote leg is sent the task alone. The query used is then recorded on
   * the result as `query`.
   */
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
  /** Names this injection. Pass it with a rating (`feedback`'s `injectionId`) to say which injection the rating is about. */
  injection_id: string
  /** What extensions returned and did. Absent when none did anything. */
  extensions?: import('./extensions/types.js').ExtensionsResult
  /**
   * Per-pack engram counts for this injection. Key is pack name or '__personal__'
   * for engrams from the user's personal store. Used for session activation-rate
   * telemetry at plur_session_end. Only present when at least one engram was injected.
   */
  injected_packs?: Record<string, number>
  /**
   * Persisted-tension warnings: present when an injected engram
   * participates in an unresolved tension (confirmed → either side injected;
   * detected → both sides injected together). Surface, don't adjudicate.
   */
  warnings?: string[]
  /**
   * Set by `injectHybrid`: which retrieval
   * legs contributed, as in `HybridSearchResult.mode`. `hybrid-degraded` = the
   * embedder was meant to run and failed, so the injection used keyword
   * matching only (`embedder_error` says why); `bm25-only` = embeddings are
   * turned off by choice, not a fault.
   */
  mode?: 'hybrid' | 'hybrid-degraded' | 'bm25-only'
  embedder_error?: string
  /** Set by `injectHybrid` when it ran without its semantic leg: why. */
  degraded_reason?: DegradedReason
  /** Set by `injectHybrid`: what the remote (server) leg
   *  did on THIS call, as on recall. */
  remote?: RecallRemoteReport
  /** Set by `injectHybrid`: false when a leg that should have contributed did
   *  not — a dialed host was not ok, or the semantic leg was cut by the
   *  deadline. */
  results_complete?: boolean
  /**
   * Present only when the instance is bound to a remote-only folder: whether the folder's team server served this
   * injection. `served: false` means no memory this time — the personal store
   * is never used instead — and an adapter says so once per session.
   */
  remote_only?: RemoteOnlyStatus
  /**
   * Pinned engrams that did NOT make this injection, with what each would have
   * cost and which cap it lost to.
   *
   * `pinned: true` means priority subject to capacity, not guaranteed
   * inclusion, so a caller must be able to see what it did not get.
   *
   * Absent when nothing was omitted.
   */
  /** The pins among `injected_ids` that load whether or not they match the task ({@link pinAlwaysLoads}); a pin that was only found relevant is not one. */
  always_on_ids?: string[]
  omitted_pinned?: Array<{ id: string; cost: number; reason: 'pinned-sub-budget' | 'total-budget' | 'hard-tier-cap' | 'soft-tier-budget' }>
  /** The query this injection searched with, exactly, when `query_context` extended it. */
  query?: string
  /** Which selection built the block (`injection.mode` or the per-call `mode`). */
  selection?: 'legacy' | 'unified'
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
