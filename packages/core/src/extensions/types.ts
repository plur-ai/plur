/**
 * The public interface of an extension (experimental, `apiVersion: 1`).
 *
 * An extension is code the owner chose to run inside PLUR. It can refuse or
 * hold a save, shape and narrow what is served, nudge ranking within a cap,
 * observe writes and what is served, and return data to the caller. The shapes
 * here follow docs/writing-extensions.md.
 */
import type { ExtensionPermission } from './package-tree.js'
import type { Engram } from '../schemas/engram.js'

/** The operations a hook can be called for. */
export type ExtensionOperation = 'learn' | 'update' | 'forget' | 'pin' | 'promote' | 'feedback' | 'recall' | 'inject' | 'sessionEnd'

/** The writes `beforeWrite` is asked about. A forget and a rating are not among them. */
export type BeforeWriteOperation = 'learn' | 'update' | 'pin' | 'promote'

/** The writes `afterWrite` sees. */
export type AfterWriteOperation = BeforeWriteOperation | 'forget' | 'feedback'

/** The operations that serve memories. */
export type ServeOperation = 'recall' | 'inject'

/** The names of the hooks an extension may register. */
export type HookName = 'beforeWrite' | 'afterWrite' | 'beforeServe' | 'rank' | 'filterServed' | 'afterServe' | 'outcome' | 'sessionStart' | 'sessionEnd'

/** The hooks that can stop a save or a search: `beforeServe` only when it is registered as a policy. */
export type PolicyHook = 'beforeWrite' | 'beforeServe' | 'filterServed'

/** One line of an extension's own records. */
export interface ExtensionRecord {
  timestamp: string
  data: unknown
}

/** An extension's own records. It sees only its own. */
export interface ExtensionRecords {
  /**
   * Add a record. With a function, its result is added: it is given the newest
   * record while nothing else writes to this kind, for data that builds on it.
   */
  append(kind: string, build: (last: ExtensionRecord | undefined) => unknown): Promise<void>
  append(kind: string, data: unknown): Promise<void>
  /** Oldest first. With `limit`, the newest that many. */
  list(kind: string, options?: { since?: string; limit?: number }): Promise<ExtensionRecord[]>
  /**
   * Read every record of a kind while nothing else writes to it. When `fn`
   * returns a list, it replaces the records. `fn` runs under a lock: no
   * network or model calls in it, and no other records call for this kind.
   */
  update(kind: string, fn: (records: ExtensionRecord[]) => ExtensionRecord[] | void | Promise<ExtensionRecord[] | void>): Promise<void>
  /** A text that differs whenever the records of this kind changed. Cheap: it reads none of them. */
  stamp(kind: string): Promise<string>
  /** A separate set of records under a key, for example one per agent. */
  partition(key: string): ExtensionRecords
  /** The keys of the partitions that hold records. */
  partitions(): Promise<string[]>
}

/** Two memories and how alike they are (cosine, or shared words when no meaning model runs). */
export interface MemoryPair { a: string; b: string; score: number }

/** Memories given together: one recorded injection. */
export interface CoInjection { injectionId: string; timestamp: string; ids: string[]; session?: string }

/**
 * Reading memories. Nothing here counts as use: no recency, no frequency. What
 * is returned is a copy, within the scopes of the call or command the
 * extension works for, less what other extensions withhold.
 */
export interface ExtensionMemoryReads {
  recall(query: string, options?: { limit?: number; scope?: string; domain?: string }): Promise<Engram[]>
  /** Every memory of exactly this scope (of every permitted scope when none is named). */
  list(options?: { scope?: string; domain?: string; limit?: number }): Promise<Engram[]>
  getById(id: string): Promise<Engram | null>
  /** How alike each pair of these memories is; at most 200 ids. */
  similarity(ids: readonly string[]): Promise<{ mode: 'cosine' | 'lexical'; pairs: MemoryPair[] }>
  /** Which memories were injected together, oldest first; the newest `limit` (default 1,000). */
  coInjections(options?: { since?: string; limit?: number }): Promise<CoInjection[]>
  /** The engine's clock. */
  now(): Date
}

/** What an extension may say about a memory it saves. */
export interface ExtensionLearnContext {
  type?: 'behavioral' | 'terminological' | 'procedural' | 'architectural'
  scope?: string
  domain?: string
  tags?: string[]
  rationale?: string
  source?: string
  visibility?: 'private' | 'public' | 'template'
  /** The memories this one replaces, once the owner releases it. Their text is kept. */
  supersedes?: string[]
  related?: string[]
  derived_from?: string | null
  valid_from?: string
  valid_until?: string
  /** Its own data on the memory, `structured_data.<extension name>`: at most 8 KB of JSON. */
  slot?: unknown
}

/** What an extension may change on a memory. A locked memory: its own slot only. */
export interface ExtensionMemoryUpdate {
  tags?: string[]
  domain?: string
  related?: string[]
  /** How settled it is. Neither locks nor releases a memory. */
  commitment?: 'exploring' | 'leaning' | 'decided'
  /** Its own data on the memory; `null` removes it. */
  slot?: unknown
}

/** A memory that was saved or changed. Only the id, and the words the extension gave, when it or the person it acts for may not read it. */
export type SavedMemory = Pick<Engram, 'id'> & Partial<Engram>

/** Memory access for jobs and operations. Needs the permission `write-memories`. */
export interface ExtensionMemory extends ExtensionMemoryReads {
  /**
   * Save a memory under the same checks as any other save. It is a draft
   * until the owner releases it, and it carries the extension's name. An exact
   * copy of a memory already there saves nothing and returns that one.
   */
  learn(statement: string, context?: ExtensionLearnContext): Promise<SavedMemory>
  update(id: string, change: ExtensionMemoryUpdate): Promise<SavedMemory>
  /** Put a contradiction between two of the owner's own memories on their review list. It resolves nothing. */
  noteContradiction(a: string, b: string, reason: string): Promise<void>
}

/** What every hook receives beside its event. */
export interface HookContext {
  extension: { name: string; version: string; options: Record<string, unknown> }
  /** The folder of this PLUR home. */
  readonly home: string
  operation: ExtensionOperation
  /** The caller's readable scopes, when the operation has them. */
  scopes?: readonly string[]
  /** Who is acting (agent, user, cli), as core knows it. */
  actor?: string
  /** The app that asked, as it named itself. Anyone can claim any name: not a basis for a permission. */
  claimedClient?: Readonly<{ name: string; version?: string }>
  /** Opaque values the caller passed. Core passes them through and does not read them. */
  hints: Readonly<Record<string, unknown>>
  /** True when this folder keeps nothing on this machine. */
  remoteOnly: boolean
  /** The session this belongs to, when the caller named one. */
  session?: string
  /**
   * What extensions listed before this one did in the same call: the data each
   * returned, and how it narrowed a search. A copy.
   */
  prior: Readonly<Record<string, PriorWork>>
  records: ExtensionRecords
  /** Reading memories. Needs the permission `memory-text`. */
  memory: ExtensionMemoryReads
  /** When this hook's time limit ends (epoch milliseconds), and how long is left. */
  deadline: { at: number; remainingMs(): number }
  log: { warn(msg: string): void; info(msg: string): void }
}

/** What an earlier extension did in the same call. */
export interface PriorWork {
  data?: unknown
  narrowed?: { query?: string; scopes?: readonly string[]; limit?: number; criteria?: ServeCriteria }
}

/** What `setup` receives when core loads the extension. */
export interface SetupContext {
  extension: { name: string; version: string; options: Record<string, unknown> }
  /** The folder of this PLUR home. */
  readonly home: string
  log: { warn(msg: string): void; info(msg: string): void }
}

/** What `migrate` receives: the extension's own records, to bring up to date. */
export interface MigrateContext extends SetupContext {
  records: ExtensionRecords
}

/** What a job or an operation receives: a hook's context with write access, and without a hooked operation. */
export interface JobContext extends Omit<HookContext, 'operation' | 'memory' | 'prior'> {
  memory: ExtensionMemory
  /**
   * Ask the model the host supplies. Needs the permission `model-calls`.
   * Throws when the host supplies none, or the day's budget is used up.
   */
  llm(prompt: string): Promise<string>
}

/** Something the host or an agent can ask an extension to do: `plur ext <name> <operation>`, `plur_extension`. */
export interface ExtensionOperationDefinition {
  /** One line, shown to whoever may call it. */
  description?: string
  /** How long it may run. Default 10 seconds, at most 5 minutes. */
  timeout_ms?: number
  /** Its answer is JSON, at most 64 KB. */
  run(args: Record<string, unknown>, ctx: JobContext): unknown
}

/** A maintenance job an extension declares. The host runs it; core does not schedule anything. */
export interface ExtensionJob {
  name: string
  /** Advice for the host (a cron expression). */
  schedule?: string
  /** How long one run may take, in milliseconds (default 10 minutes, at most 1 hour). */
  timeout_ms?: number
  run(ctx: JobContext): unknown
}

// ── Writes ────────────────────────────────────────────────────────────────

export interface BeforeWriteEvent {
  operation: BeforeWriteOperation
  /** The engram as it will be saved. */
  engram: Engram
  /** The store it belongs to: `primary`, the scope of a configured store, or `pack:<name>`. */
  store: string
}

/** Allow the write, refuse it, or (learn and update) hold it as a draft. */
export type BeforeWriteResult =
  | { allow: true; data?: unknown }
  | { allow: false; reason: string; data?: unknown }
  | { hold: true; reason: string; data?: unknown }

export interface AfterWriteEvent {
  operation: AfterWriteOperation
  /** The engram the write committed (for a forget: the engram that was forgotten). Forgetting one saved more than once lowers its count: an `update`. */
  engram: Engram
  /** The store it belongs to: `primary`, the scope of a configured store, or `pack:<name>`. */
  store: string
}

/** What an observer may hand back. */
export interface ObserverResult {
  data?: unknown
}

// ── What is served ────────────────────────────────────────────────────────

export interface BeforeServeRequest {
  operation: ServeOperation
  /** The query or task text. */
  task: string
  /** The scopes this call may read. Absent: the call names none. */
  scopes?: readonly string[]
  limit?: number
  budget?: number
}

export interface BeforeServeResult {
  /** Replaces the search text. The task text the model sees is unchanged. */
  query?: string
  /** Extra search phrasings, searched alongside the query. */
  expansions?: string[]
  criteria?: ServeCriteria
  /** A subset of the call's scopes. Anything else is ignored and reported. */
  scopes?: string[]
  /** May only lower the limit. */
  limit?: number
  /**
   * Ids of memories to serve as well, at most 10 per call. Each one is served
   * only if it could be loaded automatically for this caller: not forgotten,
   * waiting for review, replaced, out of date or outside the caller's scopes.
   */
  include?: string[]
  /** A short block of text for the model, at most 1,000 characters. */
  context?: string
  data?: unknown
}

/** Criteria only remove candidates. */
export interface ServeCriteria {
  /** Only these domains. */
  domains?: string[]
  /** Only these engram types. */
  kinds?: string[]
  /** Drop matches less close than this (when an embedder runs). */
  minCloseness?: number
}

/** One scored candidate, before the list is cut to size. */
export interface RankItem {
  id: string
  score: number
}

export interface RankResult {
  /**
   * Nudges by engram id, as a share of the pool's score range: `0.25` lifts an
   * item by a quarter of the distance between the weakest and the strongest
   * match. Core clamps each to the extension's `rank_cap`.
   */
  adjustments?: Record<string, number>
  data?: unknown
}

/** One item being served. */
export interface ServedItem {
  id: string
  statement: string
  kind: string
  /** The store it belongs to: `primary`, the scope of a configured store, or `pack:<name>`. */
  store: string
  score: number
  /** Cosine similarity to the task, when an embedder ran. */
  closeness?: number
}

export interface FilterServedResult {
  /** Ids to remove from what is served. */
  remove?: string[]
  /** Why they are removed. */
  reason?: string
  data?: unknown
}

export interface AfterServeEvent {
  operation: ServeOperation
  task: string
  items: readonly ServedItem[]
  injectionId?: string
  /** False when no meaning model compared memories with the task, so an item without `closeness` says nothing. */
  embedder: boolean
}

export interface AfterServeResult extends ObserverResult {
  /** A short label for an item being served, by id: at most 24 letters, digits, spaces, "-" or "_". Shown beside it, under the extension's name. */
  labels?: Record<string, string>
  /** A short block of text for the model, at most 1,000 characters. */
  context?: string
}

export interface OutcomeEvent {
  injectionId: string
  engramId: string
  signal: 'positive' | 'negative' | 'neutral'
  source: string
  /** What the caller said about the outcome: a value, a channel, a baseline, who judged. Not read or stored by core. */
  payload?: unknown
}

// ── Sessions ──────────────────────────────────────────────────────────────

export interface SessionStartEvent {
  /** What the session is about, as its first injection was asked. */
  task: string
}

export interface SessionStartResult extends ObserverResult {
  /** Text for the first injection of the session, in the same share of its budget as `beforeServe`'s. */
  context?: string
}

export interface SessionEndEvent {
  summary: string
}

export interface SessionEndResult extends ObserverResult {
  /** Memories to save as drafts for the owner's review, at most 5. Needs the permission `write-memories`. */
  propose?: Array<{ statement: string } & ExtensionLearnContext>
}

// ── The extension ─────────────────────────────────────────────────────────

type MaybePromise<T> = T | Promise<T>

export interface ExtensionHooks {
  beforeWrite?(event: BeforeWriteEvent, ctx: HookContext): MaybePromise<BeforeWriteResult>
  afterWrite?(event: AfterWriteEvent, ctx: HookContext): MaybePromise<ObserverResult | void>
  beforeServe?(request: BeforeServeRequest, ctx: HookContext): MaybePromise<BeforeServeResult | void>
  rank?(pool: readonly RankItem[], ctx: HookContext): MaybePromise<RankResult | void>
  filterServed?(items: readonly ServedItem[], ctx: HookContext): MaybePromise<FilterServedResult | void>
  afterServe?(event: AfterServeEvent, ctx: HookContext): MaybePromise<AfterServeResult | void>
  outcome?(event: OutcomeEvent, ctx: HookContext): MaybePromise<void>
  sessionStart?(event: SessionStartEvent, ctx: HookContext): MaybePromise<SessionStartResult | void>
  sessionEnd?(event: SessionEndEvent, ctx: HookContext): MaybePromise<SessionEndResult | void>
}

export interface PlurExtension {
  apiVersion: 1
  /** Unique. Also the name of its records and of the data it returns. */
  name: string
  version: string
  /** Runs once, when core loads the extension. It may not call back into the `Plur` instance. */
  setup?(ctx: SetupContext): MaybePromise<void>
  /**
   * Bring this extension's records from the version that last ran here to this
   * one. Runs before `setup`, once per version change, with a 30 second limit.
   * A crash part way means it runs again from the same `fromVersion`.
   */
  migrate?(fromVersion: string, ctx: MigrateContext): MaybePromise<void>
  /**
   * The extension cannot work without its records. In a folder that keeps
   * nothing on this machine it is not loaded.
   */
  needsLocalRecords?: boolean
  hooks?: ExtensionHooks
  /**
   * How a failing `beforeServe` is treated. `shape` (the default): the hook is
   * skipped and the original query runs. `policy`: the call is refused.
   */
  beforeServeMode?: 'shape' | 'policy'
  jobs?: ExtensionJob[]
  operations?: Record<string, ExtensionOperationDefinition>
  /** Checks `plur doctor` shows: is a source reachable, did the job run. */
  checks?: ExtensionCheck[]
  /** A few words for the receipt, at most 300 characters on one line: an advice-taken rate, what a loop learned. */
  receipt?(ctx: CheckContext): MaybePromise<string | void>
}

/** What a check or a receipt section receives: it reads, and changes nothing. */
export type CheckContext = Omit<JobContext, 'memory' | 'llm'> & { memory: ExtensionMemoryReads }

export interface ExtensionCheck {
  name: string
  run(ctx: CheckContext): MaybePromise<{ status: 'ok' | 'warn' | 'fail'; detail?: string }>
}

/** An extension together with the settings its user chose for it. */
export interface ExtensionRegistration {
  extension: PlurExtension
  /** Passed to the extension as `ctx.extension.options`. */
  options?: Record<string, unknown>
  /** How far its `rank` hook may move an item, as a share of the score range (0 to 1, default 0.5). */
  rank_cap?: number
  /** The time limit of its `beforeWrite` hook in milliseconds (default 1,000, at most 5,000). */
  before_write_timeout_ms?: number
  /** How many model calls it may make in a day (default 50). */
  llm_calls_per_day?: number
  /** Which of its policy hooks are active. One left out neither runs nor blocks anything. Default: all. */
  policies?: readonly PolicyHook[]
  /** What its approval lets it do through PLUR. Absent for an extension passed in code: everything. */
  permissions?: readonly ExtensionPermission[]
}

// ── What comes back to the caller ─────────────────────────────────────────

/** One thing an extension did, or that core did about it, during a call. */
export interface ExtensionReportEntry {
  extension: string
  hook: HookName | 'data'
  reason: string
  /** How many items the entry is about, when it counts something. */
  count?: number
}

/** What extensions did during one call. */
export interface ExtensionReport {
  /** Hooks that did not take effect: a failed or late hook that core skipped. */
  skipped: ExtensionReportEntry[]
  /** Writes and calls an extension refused, and lists it withheld. */
  refused: ExtensionReportEntry[]
  /** What core dropped from a hook's answer: a widening, an unknown id, oversized data. */
  warnings: ExtensionReportEntry[]
  /** Saves an extension held as drafts. */
  held?: ExtensionReportEntry[]
  /** Items an extension removed from what is served. */
  removed?: ExtensionReportEntry[]
  /** Ranking nudges core applied. */
  adjusted?: ExtensionReportEntry[]
  /** Memories served because an extension asked for them by id. */
  added?: ExtensionReportEntry[]
  /** Recall only: text extensions offered for the model. An injection puts it in its block instead. */
  context?: Array<{ extension: string; text: string }>
  /** Labels extensions gave to served items, by memory id. */
  labels?: Record<string, { extension: string; label: string }>
}

/** What one extension did, as counts. What the session receipt adds up. */
export interface ExtensionActivity {
  /** Saves and searches it refused. */
  refused: number
  /** Saves it held for review. */
  held: number
  /** Drafts it holds that went to a team server, to be reviewed there. */
  sent_for_review: number
  /** Memories it kept from being served. */
  withheld: number
  /** Memories served because it asked for them. */
  added: number
  /** Memories whose rank it adjusted. */
  reordered: number
  /** Memories it saved. */
  saved: number
  /** Memories it changed, contradictions it noted included. */
  changed: number
  /** Jobs and operations it ran. */
  ran: number
  /** Times one of its hooks, jobs or operations threw, was late or gave no usable answer. */
  failed: number
}

/**
 * `result.extensions`: the data each extension returned, under its name, and
 * the report under `report`. The whole key is absent when no extension
 * returned or did anything.
 */
export type ExtensionsResult = { report: ExtensionReport } & { [extension: string]: unknown }
