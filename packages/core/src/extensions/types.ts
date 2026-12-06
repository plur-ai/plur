/**
 * The public interface of an extension (experimental, `apiVersion: 1`).
 *
 * An extension is code the owner chose to run inside PLUR. It can refuse or
 * hold a save, shape and narrow what is served, nudge ranking within a cap,
 * observe writes and what is served, and return data to the caller. The shapes
 * here follow docs/design/extensions-v1.md, sections 3 to 6.
 */
import type { Engram } from '../schemas/engram.js'

/** The operations a hook can be called for. */
export type ExtensionOperation = 'learn' | 'update' | 'forget' | 'pin' | 'promote' | 'feedback' | 'recall' | 'inject'

/** The writes `beforeWrite` is asked about. A forget and a rating are not among them. */
export type BeforeWriteOperation = 'learn' | 'update' | 'pin' | 'promote'

/** The writes `afterWrite` sees. */
export type AfterWriteOperation = BeforeWriteOperation | 'forget' | 'feedback'

/** The operations that serve memories. */
export type ServeOperation = 'recall' | 'inject'

/** The names of the hooks an extension may register. */
export type HookName = 'beforeWrite' | 'afterWrite' | 'beforeServe' | 'rank' | 'filterServed' | 'afterServe' | 'outcome'

/** One line of an extension's own records. */
export interface ExtensionRecord {
  timestamp: string
  data: unknown
}

/** An extension's own records. It sees only its own. */
export interface ExtensionRecords {
  append(kind: string, data: unknown): Promise<void>
  /** Oldest first. With `limit`, the newest that many. */
  list(kind: string, options?: { since?: string; limit?: number }): Promise<ExtensionRecord[]>
  /**
   * Read every record of a kind while nothing else writes to it. When `fn`
   * returns a list, it replaces the records. `fn` runs under a lock: no
   * network or model calls in it, and no other records call for this kind.
   */
  update(kind: string, fn: (records: ExtensionRecord[]) => ExtensionRecord[] | void | Promise<ExtensionRecord[] | void>): Promise<void>
  /** A separate set of records under a key, for example one per agent. */
  partition(key: string): ExtensionRecords
}

/** What every hook receives beside its event. */
export interface HookContext {
  extension: { name: string; version: string; options: Record<string, unknown> }
  operation: ExtensionOperation
  /** The caller's readable scopes, when the operation has them. */
  scopes?: readonly string[]
  /** Who is acting (agent, user, cli), as core knows it. */
  actor?: string
  /** Opaque values the caller passed. Core passes them through and does not read them. */
  hints: Readonly<Record<string, unknown>>
  /** True when this folder keeps nothing on this machine. */
  remoteOnly: boolean
  records: ExtensionRecords
  /** When this hook's time limit ends (epoch milliseconds), and how long is left. */
  deadline: { at: number; remainingMs(): number }
  log: { warn(msg: string): void; info(msg: string): void }
}

/** What `setup` receives when core loads the extension. */
export interface SetupContext {
  extension: { name: string; version: string; options: Record<string, unknown> }
  log: { warn(msg: string): void; info(msg: string): void }
}

/** What `migrate` receives: the extension's own records, to bring up to date. */
export interface MigrateContext extends SetupContext {
  records: ExtensionRecords
}

/** What a job receives: a hook's context without an operation. */
export type JobContext = Omit<HookContext, 'operation'>

/** A maintenance job an extension declares. The host runs it; core does not schedule anything. */
export interface ExtensionJob {
  name: string
  /** Advice for the host (a cron expression). */
  schedule?: string
  run(ctx: JobContext): void | Promise<void>
}

// ── Writes ────────────────────────────────────────────────────────────────

export interface BeforeWriteEvent {
  operation: BeforeWriteOperation
  /** The engram as it will be saved. */
  engram: Engram
}

/** Allow the write, refuse it, or (learn and update) hold it as a draft. */
export type BeforeWriteResult =
  | { allow: true; data?: unknown }
  | { allow: false; reason: string; data?: unknown }
  | { hold: true; reason: string; data?: unknown }

export interface AfterWriteEvent {
  operation: AfterWriteOperation
  /** The engram the write committed (for a forget: the engram that was forgotten). */
  engram: Engram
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
}

export interface AfterServeResult extends ObserverResult {
  /** A short block of text for the model, at most 1,000 characters. */
  context?: string
}

export interface OutcomeEvent {
  injectionId: string
  engramId: string
  signal: 'positive' | 'negative' | 'neutral'
  source: string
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
}

/** What one extension did, as counts. What the session receipt adds up. */
export interface ExtensionActivity {
  /** Saves and searches it refused. */
  refused: number
  /** Saves it held for review. */
  held: number
  /** Memories it kept from being served. */
  withheld: number
  /** Memories served because it asked for them. */
  added: number
  /** Memories whose rank it adjusted. */
  reordered: number
  /** Times one of its hooks threw, was late or gave no usable answer. */
  failed: number
}

/**
 * `result.extensions`: the data each extension returned, under its name, and
 * the report under `report`. The whole key is absent when no extension
 * returned or did anything.
 */
export type ExtensionsResult = { report: ExtensionReport } & { [extension: string]: unknown }
