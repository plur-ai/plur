/**
 * Runs extension hooks and combines what they answer.
 *
 * One `HookRunner` per engine holds the registered extensions in the order
 * they were listed. An operation that has extensions to ask calls `begin()`
 * once and then the hook kinds it reaches; `result()` is what it returns to the
 * caller as `result.extensions`. An engine with no extension has no runner at
 * all, so nothing here runs for it.
 *
 * Extensions are trusted code running in this process. What follows is what
 * the runner does around a hook, not a sandbox: a hook that blocks the thread
 * without yielding cannot be interrupted, so its time limit is only applied
 * once it returns.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { DEADLINE_MISSED, withDeadline } from '../deadline.js'
import { logger } from '../logger.js'
import { extensionNameProblem } from './names.js'
import type { MemoryCaller } from './memory.js'
import type { ExtensionPermission } from './package-tree.js'
import { policesOf, policyStandIn, registeredHooks, switchedOff } from './policy-fallback.js'
import type { Requester } from '../serve-rule.js'
import { unwritable } from './records.js'
import { boundedReason, OperationReport } from './report.js'
import type {
  PriorWork, SessionEndEvent, SessionEndResult, SessionStartEvent, SessionStartResult, ExtensionMemory, ExtensionMemoryReads, JobContext, ExtensionActivity, AfterServeEvent, AfterServeResult, AfterWriteEvent, BeforeServeRequest, BeforeServeResult, BeforeWriteEvent, BeforeWriteResult,
  ExtensionOperation, ExtensionRecords, ExtensionRegistration, ExtensionsResult, FilterServedResult, HookContext, HookName,
  ObserverResult, OutcomeEvent, PlurExtension, RankItem, RankResult, ServeCriteria, ServedItem,
} from './types.js'

/** The time limits of each hook kind, in milliseconds. */
export const HOOK_LIMITS = {
  /** `beforeServe`, `rank`, `filterServed`, `afterServe` when the operation has no deadline of its own. */
  serveDefaultMs: 250,
  /** `beforeWrite`, unless the extension's registration sets another. */
  beforeWriteMs: 1000,
  /** The longest `beforeWrite` limit a registration may ask for. */
  beforeWriteMaxMs: 5000,
  /** `afterWrite`, `outcome`, and `setup`. */
  observerMs: 5000,
}

/**
 * What all extensions together may take of one operation, in milliseconds,
 * whatever their own limits add up to. The engine passes these as
 * `OperationInput.totalMs`.
 */
export const HOOK_TOTALS = {
  /** The `beforeWrite` hooks of one save. */
  writeMs: 5000,
  /** The `beforeServe`, `rank`, `filterServed` and `afterServe` hooks of one search or injection. */
  serveMs: 1000,
  /** How long an operation waits for extensions that are still starting. */
  startMs: 5000,
}

/** The limits of work an extension does when asked: jobs and operations. */
export const WORK_LIMITS = {
  jobMs: 10 * 60_000,
  jobMaxMs: 60 * 60_000,
  operationMs: 10_000,
  operationMaxMs: 5 * 60_000,
  /** The most JSON an operation may answer with, or a job may report. */
  answerBytes: 64 * 1024,
}

/** A label an extension may put on a served item. */
const LABEL = /^[\p{L}\p{N}](?:[\p{L}\p{N} _-]{0,22}[\p{L}\p{N}])?$/u

/** The most memories one extension may propose when a session ends. */
export const PROPOSALS_MAX = 5

/** The most memories extensions may ask to have served in one call. */
export const INCLUDE_MAX = 10

/** How far a `rank` hook may move an item when its registration names no cap. */
export const DEFAULT_RANK_CAP = 0.5

/** The longest context block one extension may add for the model, in characters. */
export const CONTEXT_MAX_CHARS = 1000

/** Counts of an extension that did nothing yet. */
export const noActivity = (): ExtensionActivity => ({ refused: 0, held: 0, sent_for_review: 0, withheld: 0, added: 0, reordered: 0, failed: 0, saved: 0, changed: 0, ran: 0 })

/** What the engine adds to the context of a job or an operation. */
export type WorkContext = Omit<JobContext, 'extension' | 'deadline' | 'log' | 'records' | 'home'>

export interface RunnerLog { warning(msg: string): void; info(msg: string): void; debug(msg: string): void }

export interface HookRunnerOptions {
  /** The caller-context storages every hook is run outside of. */
  detachFrom?: ReadonlyArray<AsyncLocalStorage<any>> // eslint-disable-line @typescript-eslint/no-explicit-any
  /** The records an extension gets as `ctx.records`. Absent: records that keep nothing. */
  records?: (extension: string) => ExtensionRecords
  /** The PLUR home, as extensions see it. */
  home?: string
  /** Runs before an extension's `setup`, for example its migration. A failure counts as a failed `setup`. */
  prepare?: (extension: PlurExtension, options: Record<string, unknown>, log: HookContext['log']) => void | Promise<void>
  log?: RunnerLog
  /** Reading memories for a hook (`ctx.memory`), and reading and writing them for a job or an operation. */
  memory?: {
    reads(caller: MemoryCaller): ExtensionMemoryReads
    access(caller: MemoryCaller): ExtensionMemory
  }
  /** Overrides of `HOOK_LIMITS`, for tests. */
  limits?: Partial<typeof HOOK_LIMITS>
}

/** What an operation tells the runner about itself. */
export interface OperationInput {
  operation: ExtensionOperation
  scopes?: readonly string[]
  actor?: string
  claimedClient?: HookContext['claimedClient']
  /** Who is asking, for memories that name their readers. */
  requester?: Requester
  hints?: Record<string, unknown>
  remoteOnly?: boolean
  session?: string
  /** The operation's own deadline (epoch milliseconds), when it has one. */
  deadlineAt?: number
  /** What the awaited hooks of this operation may take together. Absent: only each hook's own limit. */
  totalMs?: number
}

/** What the `beforeWrite` hooks decided together. */
export type WriteDecision =
  | { decision: 'allow' }
  | { decision: 'hold'; extension: string; reason: string }
  | { decision: 'refuse'; extension: string; reason: string }

/** A block of text an extension wants the model to read, under its name. */
export interface ExtensionContextBlock { extension: string; text: string }

/** What the `beforeServe` hooks made of a request. */
export interface ServePlan {
  /** Set when a policy hook refused the call. Nothing may be served. */
  refused?: { extension: string; reason: string }
  /** The search text to use in place of the task. */
  query?: string
  expansions: string[]
  criteria: ServeCriteria
  /** Memories to serve as well, by id, with the extension that asked. Core decides whether each may be. */
  include?: Array<{ extension: string; id: string }>
  /** The scopes the call may read now. An empty list means none, not all. */
  scopes?: readonly string[]
  limit?: number
  budget?: number
  context: ExtensionContextBlock[]
}

/** The actor an extension's own writes are stamped with. */
export function extensionActor(name: string): `extension:${string}` {
  return `extension:${name}`
}

/** A runner outside an engine has no memories to read. */
const NO_MEMORY: NonNullable<HookRunnerOptions['memory']> = {
  reads: () => { throw new Error('[plur] this runner has no engine, so there are no memories to read') },
  access: () => { throw new Error('[plur] this runner has no engine, so there are no memories to read') },
}

/** Model calls an extension may make in a day, unless its config entry says otherwise. */
export const DEFAULT_LLM_CALLS_PER_DAY = 50

const EMPTY_HINTS: Readonly<Record<string, unknown>> = Object.freeze({})

/** Records that keep nothing: what an extension gets until a records sink is attached. */
const NO_RECORDS: ExtensionRecords = { append: async () => {}, list: async () => [], update: async (_kind, fn) => { await fn([]) }, partition: () => NO_RECORDS, partitions: async () => [], stamp: async () => '' }

export interface Registered {
  extension: PlurExtension
  name: string
  options: Record<string, unknown>
  rankCap: number
  beforeWriteMs: number
  llmCallsPerDay: number
  permissions?: readonly ExtensionPermission[]
  /** The policy hooks that are active; absent: all. */
  policies?: ExtensionRegistration['policies']
  records: ExtensionRecords
}

type Outcome<R> = { ok: true; value: R } | { ok: false; late: boolean; reason: string }

function errorText(err: unknown): string {
  return boundedReason(err instanceof Error ? err.message : String(err), 'no message')
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

/** The part of an item a hook is shown. */
function servedView(item: ServedItem): ServedItem {
  const view: ServedItem = { id: item.id, statement: item.statement, kind: item.kind, store: item.store, score: item.score }
  if (item.closeness !== undefined) view.closeness = item.closeness
  return view
}

function stringsOf(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined
}

/**
 * Build the runner for a list of extensions, or null for an empty list: an
 * engine without extensions holds no runner and never takes a hook code path.
 */
export function createHookRunner(extensions: ReadonlyArray<PlurExtension | ExtensionRegistration>, options?: HookRunnerOptions): HookRunner | null {
  return extensions.length ? new HookRunner(extensions, options) : null
}

export class HookRunner {
  /** @internal */ readonly _registered: Registered[] = []
  /** @internal */ readonly _log: RunnerLog
  /** @internal */ readonly _limits: typeof HOOK_LIMITS
  private readonly detachFrom: ReadonlyArray<AsyncLocalStorage<unknown>>
  /** The extensions whose own write is in flight in this async context. */
  private readonly writing = new AsyncLocalStorage<readonly string[]>()
  /** Extensions whose `setup` failed: none of their hooks run. */
  private readonly failed = new Set<string>()
  private readonly prepare: HookRunnerOptions['prepare']
  /** @internal */ readonly _memory: NonNullable<HookRunnerOptions['memory']>
  /** @internal */ readonly _home: string
  /** What stands in for an extension that needs local records, in a remote-only folder. */
  private readonly withoutRecords = new Map<string, PlurExtension | null>()
  private setups: Promise<void> | null = null
  /** The extensions whose start is over, well or badly. */
  private readonly settled = new Set<string>()
  /** How long work waits for extensions that are still starting. @internal */
  startMs = HOOK_TOTALS.startMs

  /**
   * Refuses a registration core could not run safely: an unknown
   * `apiVersion`, a name that is not a plain path segment or that PLUR uses
   * itself, a name listed twice, or a `rank_cap` outside 0 to 1.
   */
  constructor(extensions: ReadonlyArray<PlurExtension | ExtensionRegistration>, options?: HookRunnerOptions) {
    this._log = options?.log ?? logger
    this._limits = { ...HOOK_LIMITS, ...options?.limits }
    this.detachFrom = options?.detachFrom ?? []
    this.prepare = options?.prepare
    this._memory = options?.memory ?? NO_MEMORY
    this._home = options?.home ?? ''
    const names = new Set<string>()
    for (const entry of extensions) {
      const reg: ExtensionRegistration = isObject(entry) && 'extension' in entry ? entry as ExtensionRegistration : { extension: entry as PlurExtension }
      const extension = reg.extension
      const name = extension?.name
      const problem = extensionNameProblem(name)
      if (problem) throw new Error(`[plur] ${problem}`)
      if (names.has(name)) throw new Error(`[plur] extension "${name}" is listed twice; names are unique`)
      if (extension.apiVersion !== 1) throw new Error(`[plur] extension "${name}" declares apiVersion ${JSON.stringify(extension.apiVersion)}; this core runs apiVersion 1`)
      const cap = reg.rank_cap ?? DEFAULT_RANK_CAP
      if (typeof cap !== 'number' || !(cap >= 0 && cap <= 1)) throw new Error(`[plur] extension "${name}": rank_cap must be a number from 0 to 1, got ${JSON.stringify(reg.rank_cap)}`)
      const asked = reg.before_write_timeout_ms
      if (asked !== undefined && !(typeof asked === 'number' && asked > 0)) throw new Error(`[plur] extension "${name}": before_write_timeout_ms must be a positive number, got ${JSON.stringify(asked)}`)
      names.add(name)
      this._registered.push({
        extension,
        name,
        options: reg.options ?? {},
        rankCap: cap,
        beforeWriteMs: Math.min(asked ?? this._limits.beforeWriteMs, this._limits.beforeWriteMaxMs),
        llmCallsPerDay: reg.llm_calls_per_day ?? DEFAULT_LLM_CALLS_PER_DAY,
        ...(reg.permissions ? { permissions: [...reg.permissions] } : {}),
        ...(reg.policies ? { policies: [...reg.policies] } : {}),
        records: options?.records?.(name) ?? NO_RECORDS,
      })
    }
    void this._ready()
  }

  /** Start one operation's pass over the hooks. */
  begin(input: OperationInput): HookOperation {
    return new HookOperation(this, input)
  }

  /**
   * Run `fn` outside the caller-context storages this runner was given, so
   * what it starts, now or from a timer later, never inherits the caller's
   * context. Every hook and every `setup` is started this way, including a
   * hook that outlives its deadline; a job runner uses it for jobs.
   */
  detached<T>(fn: () => T): T {
    let run = fn
    for (const storage of this.detachFrom) {
      const inner = run
      run = () => storage.exit(inner)
    }
    return run()
  }

  /**
   * The re-entry guard. Run `fn`, a write the named extension is making, so
   * that the extension's own hooks never run on that write; other extensions'
   * hooks still do. Hooks keep the guard of the write they run on, so a write
   * made from inside another extension's write skips both, and two extensions
   * cannot call each other without end.
   */
  asExtension<T>(name: string, fn: () => T): T {
    if (!this._registered.some(r => r.name === name)) throw new Error(`[plur] "${name}" is not a registered extension`)
    return this.writing.run([...this.inFlight(), name], fn)
  }

  /** The extensions whose own write is in flight here, outermost first. */
  inFlight(): readonly string[] {
    return this.writing.getStore() ?? []
  }

  /**
   * Run each extension's `setup` once, in order, before any of its hooks. An
   * extension whose `setup` throws or takes longer than the observer limit is
   * not loaded: it is logged by name and none of its hooks run. What a policy
   * extension would have decided is left to its stand-in ({@link policyStandIn}).
   * @internal
   */
  _ready(): Promise<void> {
    return (this.setups ??= (async () => {
      for (const reg of this._registered) {
        const log = this._hookLog(reg.name)
        try {
          const prepared = this.detached(() => this.prepare?.(reg.extension, reg.options, log))
          if (prepared) await prepared
        } catch (err) {
          this.drop(reg, err)
          this.settled.add(reg.name)
          continue
        }
        const setup = reg.extension.setup
        if (typeof setup !== 'function') { this.settled.add(reg.name); continue }
        const started = this.detached(() => new Promise<void>(resolve => resolve(setup.call(reg.extension, { extension: { name: reg.name, version: reg.extension.version, options: reg.options }, home: this._home, log }))))
        started.catch(() => {})
        try {
          if (await withDeadline(started, this._limits.observerMs) === DEADLINE_MISSED) throw new Error(`setup missed its ${this._limits.observerMs} ms time limit`)
        } catch (err) {
          this.drop(reg, err)
        }
        this.settled.add(reg.name)
      }
    })())
  }

  /** An extension that could not start: out, or replaced by its policy stand-in. */
  private drop(reg: Registered, err: unknown): void {
    this._log.warning(`[plur] extension "${reg.name}" was not loaded: ${errorText(err)}`)
    const standIn = this.standIn(reg, `it failed to start: ${errorText(err)}`)
    if (standIn) { reg.extension = standIn; delete reg.policies } else this.failed.add(reg.name)
  }

  private standIn(reg: Registered, why: string): PlurExtension | null {
    const { name, version, beforeServeMode } = reg.extension
    return policyStandIn({ name, version, polices: policesOf(registeredHooks(reg.extension, reg.policies), beforeServeMode) }, why)
  }

  /**
   * The extensions as they count for one operation. In a folder that keeps
   * nothing on this machine, one that needs its records is not loaded.
   */
  private present(remoteOnly: boolean): Registered[] {
    if (!remoteOnly) return this._registered
    return this._registered.flatMap(reg => {
      if (reg.extension.needsLocalRecords !== true) return [reg]
      if (!this.withoutRecords.has(reg.name)) {
        this._log.warning(`[plur] extension "${reg.name}" is not running here: it needs records on this machine, and this folder keeps nothing here`)
        this.withoutRecords.set(reg.name, this.standIn(reg, 'it needs records on this machine, and this folder keeps nothing here'))
      }
      const extension = this.withoutRecords.get(reg.name)
      return extension ? [{ ...reg, extension, policies: undefined }] : []
    })
  }

  /** @internal */
  _memoryCaller(reg: Registered, scopes?: readonly string[], requester?: Requester): MemoryCaller {
    return {
      name: reg.name, version: reg.extension.version,
      ...(reg.permissions ? { permissions: reg.permissions } : {}),
      ...(scopes ? { scopes } : {}),
      ...(requester ? { requester } : {}),
      within: fn => this.inFlight().includes(reg.name) ? fn() : this.asExtension(reg.name, fn),
    }
  }

  /** The extensions that can do work here once started: registered, and neither failed nor replaced by a stand-in. */
  async started(remoteOnly: boolean): Promise<Registered[]> {
    await withDeadline(this._ready(), this.startMs)
    return this.present(remoteOnly).filter(r => this.settled.has(r.name) && !this.failed.has(r.name))
  }

  /** The extensions {@link started} left out because they are still starting. */
  starting(remoteOnly: boolean): Registered[] {
    return this.present(remoteOnly).filter(r => !this.settled.has(r.name))
  }

  /**
   * Run one job or operation under a time limit, outside the caller's client
   * context and with the extension's own hooks kept out. The answer is a JSON
   * copy within {@link WORK_LIMITS}.answerBytes. Work past its limit is
   * abandoned and its context stops working: code that never gives control
   * back cannot be interrupted. `onStart` gets the work itself.
   */
  async work(reg: Registered, what: string, limitMs: number, ctx: WorkContext, run: (ctx: JobContext) => unknown, onStart?: (work: Promise<unknown>) => void): Promise<unknown> {
    const limitAt = Date.now() + limitMs
    const missed = `extension "${reg.name}": ${what} missed its ${limitMs} ms time limit`
    let over = false
    /** The same object, with every asynchronous method refusing once the time is over. */
    const whileRunning = <T extends object>(of: T): T => Object.fromEntries(Object.entries(of).map(([key, fn]) => [key,
      key === 'now' ? fn : key === 'partition' ? (name: string) => whileRunning(fn(name) as object) : async (...args: unknown[]) => { if (over) throw new Error(missed); return await fn(...args) }])) as T
    const full: JobContext = {
      ...ctx,
      home: this._home,
      extension: { name: reg.name, version: reg.extension.version, options: reg.options },
      memory: whileRunning(ctx.memory),
      llm: whileRunning({ llm: ctx.llm }).llm,
      records: whileRunning(ctx.remoteOnly ? unwritable(reg.records) : reg.records),
      deadline: { at: limitAt, remainingMs: () => Math.max(0, limitAt - Date.now()) },
      log: this._hookLog(reg.name),
    }
    const started = this.asExtension(reg.name, () => this.detached(() => new Promise<unknown>(resolve => resolve(run(full)))))
    started.catch(() => {})
    onStart?.(started)
    const value = await withDeadline(started, limitMs)
    if (value === DEADLINE_MISSED) { over = true; throw new Error(missed) }
    if (value === undefined) return null
    const json = JSON.stringify(value)
    if (json === undefined || Buffer.byteLength(json) > WORK_LIMITS.answerBytes) throw new Error(`extension "${reg.name}": ${what} answered with more than ${WORK_LIMITS.answerBytes} bytes, or not with JSON`)
    return JSON.parse(json)
  }

  /** Does any extension have one of these hooks, counting one that cannot run but decides something? */
  has(hooks: readonly HookName[], remoteOnly = false): boolean {
    return hooks.some(hook => this._eligible(hook, remoteOnly).length > 0)
  }

  /** The first extension that decides saves, or what is served. @internal */
  _policing(what: 'write' | 'serve', remoteOnly: boolean): Registered | undefined {
    const writing = this.inFlight()
    return this.present(remoteOnly).find(r => !this.failed.has(r.name) && !writing.includes(r.name)
      && policesOf(registeredHooks(r.extension, r.policies), r.extension.beforeServeMode)[what])
  }

  /** The extensions that have this hook and may run now, in registration order. @internal */
  _eligible(hook: HookName, remoteOnly: boolean): Registered[] {
    const writing = this.inFlight()
    return this.present(remoteOnly).filter(r => typeof r.extension.hooks?.[hook] === 'function' && !switchedOff(hook, r.extension.beforeServeMode, r.policies) && !this.failed.has(r.name) && !writing.includes(r.name))
  }

  /** @internal */
  _hookLog(name: string): HookContext['log'] {
    return {
      warn: msg => this._log.warning(`[plur] extension "${name}": ${msg}`),
      info: msg => this._log.info(`[plur] extension "${name}": ${msg}`),
    }
  }
}

/** One operation's pass over the hooks, and the report of what they did. */
export class HookOperation {
  private readonly report = new OperationReport()
  private readonly hints: Readonly<Record<string, unknown>>
  private readonly scopes: readonly string[] | undefined
  /** Milliseconds the awaited hooks have used. */
  spentMs = 0
  private started: Promise<boolean> | undefined
  /** What each extension did in this call, for the ones after it. */
  private readonly prior: Record<string, PriorWork> = {}
  private readonly activity = new Map<string, ExtensionActivity>()

  constructor(private readonly runner: HookRunner, private readonly input: OperationInput) {
    this.hints = input.hints ? Object.freeze({ ...input.hints }) : EMPTY_HINTS
    this.scopes = input.scopes ? Object.freeze([...input.scopes]) : undefined
  }

  /** `result.extensions` for this operation; undefined when there is nothing to return. */
  result(): ExtensionsResult | undefined {
    return this.report.result()
  }

  /** What each extension did so far, as counts; counting starts again from here. */
  takeActivity(): Map<string, ExtensionActivity> {
    const taken = new Map(this.activity)
    this.activity.clear()
    return taken
  }

  private count(extension: string, what: keyof ExtensionActivity, by = 1): void {
    let a = this.activity.get(extension)
    if (!a) this.activity.set(extension, a = noActivity())
    a[what] += by
  }

  /** Keep the data a hook returned: for the caller, and for the extensions after it. */
  private keepData(name: string, data: unknown): void {
    if (data === undefined) return
    this.report.addData(name, data)
    let copy: unknown
    try { copy = JSON.parse(JSON.stringify(data)) } catch { return }
    this.prior[name] = { ...this.prior[name], data: copy }
  }

  /** The labels `afterServe` gave, by memory id. */
  servedLabels(): Readonly<Record<string, { extension: string; label: string }>> { return this.report.labels }

  /** Note memories core served, or did not serve, because extensions asked for them by id. */
  noteIncluded(asked: NonNullable<ServePlan['include']>, served: ReadonlySet<string>): void {
    for (const name of new Set(asked.map(a => a.extension))) {
      const ids = new Set(asked.filter(a => a.extension === name).map(a => a.id))
      const added = [...ids].filter(id => served.has(id)).length
      if (added) {
        this.count(name, 'added', added)
        this.report.add('added', { extension: name, hook: 'beforeServe', reason: 'asked for by id', count: added })
      }
      if (added < ids.size) this.report.add('warnings', { extension: name, hook: 'beforeServe', reason: 'ids it asked to include were not served: unknown, already served, over the budget, or not a memory this call may be given', count: ids.size - added })
    }
  }

  /** Hand text for the model to the caller, under the extension's name (recall has no block to put it in). */
  returnContext(blocks: readonly ExtensionContextBlock[]): void {
    this.report.context.push(...blocks.map(b => ({ ...b })))
  }

  /** Note text for the model that did not fit. */
  noteContextDropped(extension: string, reason: string): void {
    this.report.add('warnings', { extension, hook: 'beforeServe', reason })
  }

  /** Wait for the extensions to start, at most {@link HOOK_TOTALS}.startMs and never past the operation's deadline. */
  private ready(): Promise<boolean> {
    return (this.started ??= (async () => {
      const left = Math.min(this.runner.startMs, (this.input.deadlineAt ?? Infinity) - Date.now())
      return left > 0 && await withDeadline(this.runner._ready(), left) !== DEADLINE_MISSED
    })())
  }

  /**
   * Call one hook of one extension under a time limit. The hook gets its own
   * copy of the event, so changing it changes nothing core holds. A hook still
   * running at its deadline is abandoned: whatever it answers later is always
   * ignored.
   */
  private async call<R>(reg: Registered, hook: HookName, event: unknown, limit: number | { at: number }): Promise<Outcome<R>> {
    const out = await this.callOnce<R>(reg, hook, event, limit)
    if (!out.ok) this.count(reg.name, 'failed')
    return out
  }

  private async callOnce<R>(reg: Registered, hook: HookName, event: unknown, limit: number | { at: number }): Promise<Outcome<R>> {
    const now = Date.now()
    const ownLimitAt = typeof limit === 'number' ? now + limit : limit.at
    // The hooks the caller waits for share one allowance per operation.
    const awaited = hook !== 'afterWrite' && hook !== 'outcome'
    const totalMs = awaited ? this.input.totalMs : undefined
    const sharedLimitAt = totalMs === undefined ? Infinity : now + totalMs - this.spentMs
    const limitAt = Math.min(ownLimitAt, sharedLimitAt)
    const limitMs = limitAt - now
    const late: Outcome<R> = {
      ok: false,
      late: true,
      reason: sharedLimitAt < ownLimitAt
        ? `extension "${reg.name}": ${hook} ran past the ${totalMs} ms all extensions share for one operation`
        : typeof limit === 'number'
        ? `extension "${reg.name}": ${hook} missed its ${limit} ms time limit`
        : `extension "${reg.name}": ${hook} missed the operation's time limit`,
    }
    if (limitMs <= 0) {
      return { ...late, reason: sharedLimitAt < ownLimitAt
        ? `extension "${reg.name}": ${hook} was not run, the ${totalMs} ms all extensions share for one operation were used up`
        : `extension "${reg.name}": ${hook} was not run, the operation's time limit had passed` }
    }
    const { input, runner } = this
    const ctx: HookContext = {
      extension: { name: reg.name, version: reg.extension.version, options: reg.options },
      home: runner._home,
      operation: input.operation,
      scopes: this.scopes,
      actor: input.actor,
      ...(input.claimedClient ? { claimedClient: input.claimedClient } : {}),
      hints: this.hints,
      remoteOnly: input.remoteOnly === true,
      ...(input.session !== undefined ? { session: input.session } : {}),
      // It can carry the question, which only an extension approved to read text is shown.
      prior: Object.freeze(Object.fromEntries(Object.entries(this.prior).filter(([name]) => name !== reg.name && (reg.permissions?.includes('memory-text') ?? true)).map(([name, work]) => [name, structuredClone(work)]))),
      records: input.remoteOnly === true ? unwritable(reg.records) : reg.records,
      // Made when a hook asks for it.
      get memory() { return runner._memory.reads(runner._memoryCaller(reg, input.scopes, input.requester)) },
      deadline: { at: limitAt, remainingMs: () => Math.max(0, limitAt - Date.now()) },
      log: this.runner._hookLog(reg.name),
    }
    const hooks = reg.extension.hooks as Record<HookName, (event: unknown, ctx: HookContext) => unknown>
    // What a hook does through the engine does not run the same extension's
    // hooks again, so a hook that searches or saves cannot call itself.
    const started = this.runner.asExtension(reg.name, () => this.runner.detached(() => new Promise<R>(resolve => resolve(hooks[hook](structuredClone(event), ctx) as R))))
    started.catch(() => {})
    try {
      const value = await withDeadline(started, limitMs)
      if (value === DEADLINE_MISSED || Date.now() > limitAt) return late
      return { ok: true, value }
    } catch (err) {
      return { ok: false, late: false, reason: `extension "${reg.name}": ${hook} threw: ${errorText(err)}` }
    } finally {
      if (awaited) this.spentMs += Date.now() - now
    }
  }

  /** The limit of a serve hook: the operation's own deadline, or the default for each hook. */
  private serveLimit(): number | { at: number } {
    return this.input.deadlineAt !== undefined ? { at: this.input.deadlineAt } : this.runner._limits.serveDefaultMs
  }

  // ── Writes ──────────────────────────────────────────────────────────────

  /**
   * Ask every `beforeWrite` hook, in order. The first refusal ends it. A hook
   * that throws, misses its time limit or gives no usable answer refuses the
   * write, with a reason naming the extension. A hold keeps a learn or an
   * update as a draft; on a pin or a promote, which have no draft form, a hold
   * refuses.
   */
  async beforeWrite(event: BeforeWriteEvent): Promise<WriteDecision> {
    const remoteOnly = this.input.remoteOnly === true
    if (!await this.ready()) {
      const policing = this.runner._policing('write', remoteOnly)
      if (!policing) return { decision: 'allow' }
      const reason = `extension "${policing.name}" decides saves and has not finished starting`
      this.count(policing.name, 'refused')
      this.count(policing.name, 'failed')
      this.report.add('refused', { extension: policing.name, hook: 'beforeWrite', reason })
      return { decision: 'refuse', extension: policing.name, reason }
    }
    let held: WriteDecision | undefined
    for (const reg of this.runner._eligible('beforeWrite', this.input.remoteOnly === true)) {
      const out = await this.call<BeforeWriteResult>(reg, 'beforeWrite', event, reg.beforeWriteMs)
      const refuse = (reason: string): WriteDecision => {
        this.count(reg.name, 'refused')
        this.report.add('refused', { extension: reg.name, hook: 'beforeWrite', reason })
        return { decision: 'refuse', extension: reg.name, reason: boundedReason(reason) }
      }
      if (!out.ok) return refuse(out.reason)
      const answer = out.value as Record<string, unknown> | undefined
      const unusable = (): WriteDecision => { this.count(reg.name, 'failed'); return refuse(`extension "${reg.name}": beforeWrite gave no decision`) }
      if (!isObject(answer)) return unusable()
      this.keepData(reg.name, answer.data)
      if (answer.allow === true) continue
      if (answer.allow === false) return refuse(boundedReason(answer.reason))
      if (answer.hold === true) {
        const reason = boundedReason(answer.reason)
        if (event.operation !== 'learn' && event.operation !== 'update') return refuse(`extension "${reg.name}" asked to hold a ${event.operation}, which cannot be held: ${reason}`)
        this.count(reg.name, 'held')
        this.report.add('held', { extension: reg.name, hook: 'beforeWrite', reason })
        held ??= { decision: 'hold', extension: reg.name, reason }
        continue
      }
      return unusable()
    }
    return held ?? { decision: 'allow' }
  }

  /** Run the observers of one kind, in order. An observer that throws or is late is logged by name and changes nothing. */
  private async observe<R>(hook: 'afterWrite' | 'afterServe' | 'outcome', event: unknown, limit: number | { at: number }, onValue?: (reg: Registered, value: R) => void): Promise<void> {
    if (!await this.ready()) return
    for (const reg of this.runner._eligible(hook, this.input.remoteOnly === true)) {
      const out = await this.call<R>(reg, hook, event, limit)
      if (out.ok) {
        if (onValue && isObject(out.value)) onValue(reg, out.value as R)
        continue
      }
      this.runner._log.warning(`[plur] ${out.reason}`)
      // An afterServe is awaited for its data, so the caller is told it returned
      // nothing. The others run after the answer; the receipt counts their failures.
      if (hook === 'afterServe') this.report.add('skipped', { extension: reg.name, hook, reason: out.reason })
    }
  }

  /**
   * Tell the `afterWrite` observers about a committed write. The promise
   * settles when each has finished or reached its limit, and never rejects;
   * the write path need not wait for it.
   */
  afterWrite(event: AfterWriteEvent): Promise<void> {
    return this.observe<ObserverResult>('afterWrite', event, this.runner._limits.observerMs, (reg, value) => this.keepData(reg.name, value.data))
  }

  /** Tell the `outcome` observers that feedback arrived for something served. Never rejects. */
  outcome(event: OutcomeEvent): Promise<void> {
    return this.observe<void>('outcome', event, this.runner._limits.observerMs)
  }

  /**
   * Tell the `afterServe` observers what is being served, and collect the data
   * and the context for the model they return. Never rejects.
   */
  async afterServe(event: AfterServeEvent): Promise<ExtensionContextBlock[]> {
    const context: ExtensionContextBlock[] = []
    await this.observe<AfterServeResult>('afterServe', event, this.serveLimit(), (reg, value) => {
      this.keepData(reg.name, value.data)
      this.addContext(context, reg.name, 'afterServe', value.context)
      if (!isObject(value.labels)) return
      const served = new Set(event.items.map(i => i.id))
      let ignored = 0
      for (const [id, label] of Object.entries(value.labels)) {
        // One label per item: the first extension's stands.
        if (!served.has(id) || typeof label !== 'string' || !LABEL.test(label)) ignored++
        else this.report.labels[id] ??= { extension: reg.name, label }
      }
      if (ignored) this.report.add('warnings', { extension: reg.name, hook: 'afterServe', reason: 'labels that are not at most 24 plain characters, or for items not served, were ignored', count: ignored })
    })
    return context
  }

  /** Ask the `sessionStart` hooks for text for the session's first injection. One that fails is skipped and reported. */
  async sessionStart(event: SessionStartEvent): Promise<ExtensionContextBlock[]> {
    const context: ExtensionContextBlock[] = []
    if (!await this.ready()) return context
    for (const reg of this.runner._eligible('sessionStart', this.input.remoteOnly === true)) {
      const out = await this.call<SessionStartResult | void>(reg, 'sessionStart', event, this.serveLimit())
      if (!out.ok) { this.report.add('skipped', { extension: reg.name, hook: 'sessionStart', reason: out.reason }); continue }
      if (!isObject(out.value)) continue
      this.keepData(reg.name, out.value.data)
      this.addContext(context, reg.name, 'sessionStart', out.value.context)
    }
    return context
  }

  /** Tell the `sessionEnd` hooks a session ended, and collect the memories they propose. */
  async sessionEnd(event: SessionEndEvent): Promise<Array<{ reg: Registered; propose: NonNullable<SessionEndResult['propose']> }>> {
    const proposals: Array<{ reg: Registered; propose: NonNullable<SessionEndResult['propose']> }> = []
    if (!await this.ready()) return proposals
    for (const reg of this.runner._eligible('sessionEnd', this.input.remoteOnly === true)) {
      const out = await this.call<SessionEndResult | void>(reg, 'sessionEnd', event, this.runner._limits.observerMs)
      if (!out.ok) { this.report.add('skipped', { extension: reg.name, hook: 'sessionEnd', reason: out.reason }); continue }
      if (!isObject(out.value)) continue
      this.keepData(reg.name, out.value.data)
      const propose = (Array.isArray(out.value.propose) ? out.value.propose : []).filter(p => isObject(p) && typeof p.statement === 'string')
      if (propose.length > PROPOSALS_MAX) this.report.add('warnings', { extension: reg.name, hook: 'sessionEnd', reason: `only ${PROPOSALS_MAX} memories may be proposed; the rest were ignored`, count: propose.length - PROPOSALS_MAX })
      if (propose.length) proposals.push({ reg, propose: propose.slice(0, PROPOSALS_MAX) })
    }
    return proposals
  }

  /** Note a proposed memory that could not be saved. */
  noteNotSaved(extension: string, reason: string): void {
    this.report.add('skipped', { extension, hook: 'sessionEnd', reason })
  }

  private addContext(into: ExtensionContextBlock[], extension: string, hook: HookName, text: unknown): void {
    if (typeof text !== 'string' || !text) return
    const chars = [...text]
    if (chars.length > CONTEXT_MAX_CHARS) this.report.add('warnings', { extension, hook, reason: `context of ${chars.length} characters was cut to ${CONTEXT_MAX_CHARS}` })
    into.push({ extension, text: chars.length > CONTEXT_MAX_CHARS ? chars.slice(0, CONTEXT_MAX_CHARS).join('') : text })
  }

  // ── What is served ──────────────────────────────────────────────────────

  /**
   * Ask every `beforeServe` hook, in order, and combine their answers. A hook
   * can only narrow: the scopes it returns are intersected with the scopes
   * still permitted, so a scope outside them cannot be added, and a limit is
   * only ever lowered. Each later hook sees the request as narrowed so far.
   * What was dropped is reported. A failing hook is skipped when it shapes the
   * query and refuses the call when the extension registered it as policy.
   */
  async beforeServe(request: BeforeServeRequest): Promise<ServePlan> {
    const refused = (extension: string, reason: string): ServePlan => {
      this.count(extension, 'refused')
      this.report.add('refused', { extension, hook: 'beforeServe', reason })
      return { expansions: [], criteria: {}, context: [], refused: { extension, reason: boundedReason(reason) } }
    }
    const ready = await this.ready()
    if (!ready) {
      const policing = this.runner._policing('serve', this.input.remoteOnly === true)
      if (policing) return refused(policing.name, `extension "${policing.name}" decides what is served and has not finished starting`)
    }
    const limit = this.serveLimit()
    const plan: ServePlan = { expansions: [], criteria: {}, context: [] }
    if (request.scopes !== undefined) plan.scopes = [...request.scopes]
    if (request.limit !== undefined) plan.limit = request.limit
    if (request.budget !== undefined) plan.budget = request.budget
    if (!ready) return plan
    for (const reg of this.runner._eligible('beforeServe', this.input.remoteOnly === true)) {
      const narrowed: BeforeServeRequest = { operation: request.operation, task: request.task }
      if (plan.scopes !== undefined) narrowed.scopes = plan.scopes
      if (plan.limit !== undefined) narrowed.limit = plan.limit
      if (plan.budget !== undefined) narrowed.budget = plan.budget
      const out = await this.call<BeforeServeResult | void>(reg, 'beforeServe', narrowed, limit)
      if (!out.ok) {
        if (reg.extension.beforeServeMode === 'policy') {
          return refused(reg.name, out.reason)
        }
        this.report.add('skipped', { extension: reg.name, hook: 'beforeServe', reason: out.reason })
        continue
      }
      const answer = out.value
      if (!isObject(answer)) continue
      const warn = (reason: string) => this.report.add('warnings', { extension: reg.name, hook: 'beforeServe', reason })
      this.keepData(reg.name, answer.data)
      if (typeof answer.query === 'string' && answer.query) plan.query = answer.query
      for (const phrase of stringsOf(answer.expansions) ?? []) if (phrase && !plan.expansions.includes(phrase)) plan.expansions.push(phrase)
      const wanted = stringsOf(answer.scopes)
      if (wanted) {
        const permitted = plan.scopes
        if (permitted === undefined) plan.scopes = [...new Set(wanted)]
        else {
          plan.scopes = permitted.filter(scope => wanted.includes(scope))
          const outside = wanted.filter(scope => !permitted.includes(scope))
          if (outside.length) warn(`scopes outside what the call may read were ignored: ${outside.join(', ')}`)
        }
      }
      const work: PriorWork['narrowed'] = {
        ...(typeof answer.query === 'string' ? { query: answer.query } : {}), ...(wanted ? { scopes: [...(plan.scopes ?? [])] } : {}),
        ...(typeof answer.limit === 'number' ? { limit: answer.limit } : {}), ...(isObject(answer.criteria) ? { criteria: this.narrowCriteria({}, answer.criteria) } : {}),
      }
      if (Object.keys(work).length > 0) this.prior[reg.name] = { ...this.prior[reg.name], narrowed: work }
      if (answer.limit !== undefined) {
        const limit = answer.limit
        if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0) warn(`a limit of ${String(limit)} is not usable and was ignored`)
        else if (plan.limit !== undefined && limit > plan.limit) warn(`a limit of ${limit} would raise the limit of ${plan.limit} and was ignored`)
        else plan.limit = Math.min(plan.limit ?? limit, limit)
      }
      if (isObject(answer.criteria)) this.narrowCriteria(plan.criteria, answer.criteria)
      const have = plan.include ?? []
      const include = [...new Set(stringsOf(answer.include) ?? [])].filter(id => id && !have.some(i => i.id === id))
      if (include.length > INCLUDE_MAX - have.length) warn(`only ${INCLUDE_MAX} memories may be asked for in one call; the rest were ignored`)
      if (include.length) plan.include = [...have, ...include.map(id => ({ extension: reg.name, id }))].slice(0, INCLUDE_MAX)
      this.addContext(plan.context, reg.name, 'beforeServe', answer.context)
    }
    return plan
  }

  /** Criteria only remove candidates: lists are intersected and the closeness floor only rises. */
  private narrowCriteria(into: ServeCriteria, more: ServeCriteria): ServeCriteria {
    for (const key of ['domains', 'kinds'] as const) {
      const wanted = stringsOf(more[key])
      if (!wanted) continue
      const current = into[key]
      into[key] = current ? current.filter(v => wanted.includes(v)) : [...new Set(wanted)]
    }
    const floor = more.minCloseness
    if (typeof floor === 'number' && Number.isFinite(floor)) into.minCloseness = Math.max(into.minCloseness ?? floor, floor)
    return into
  }

  /**
   * Let the `rank` hooks nudge scores. An adjustment is a share of the pool's
   * score range. Each extension's adjustment is clamped to its own `rank_cap`,
   * the adjustments are summed, and the sum is clamped to the highest cap among
   * the extensions that answered. An item is never added or removed: the pool
   * comes back with the same items, ordered by the new scores; items that tie keep their
   * earlier order, so at a cap of 0.5 the weakest match cannot pass the
   * strongest. An id outside the pool is ignored and reported. A hook that
   * throws or is late is skipped and reported.
   */
  async rank<T extends RankItem>(pool: readonly T[]): Promise<T[]> {
    if (!await this.ready()) return [...pool]
    const handed: RankItem[] = pool.map(item => ({ id: item.id, score: item.score }))
    const limit = this.serveLimit()
    const index = new Map(pool.map((item, i) => [item.id, i]))
    const total = new Array<number>(pool.length).fill(0)
    let highestCap = 0
    let moved = false
    for (const reg of this.runner._eligible('rank', this.input.remoteOnly === true)) {
      const out = await this.call<RankResult | void>(reg, 'rank', handed, limit)
      if (!out.ok) {
        this.report.add('skipped', { extension: reg.name, hook: 'rank', reason: out.reason })
        continue
      }
      const answer = out.value
      if (!isObject(answer)) continue
      this.keepData(reg.name, answer.data)
      highestCap = Math.max(highestCap, reg.rankCap)
      if (!isObject(answer.adjustments)) continue
      let applied = 0
      let ignored = 0
      for (const [id, raw] of Object.entries(answer.adjustments)) {
        const at = index.get(id)
        if (at === undefined || typeof raw !== 'number' || !Number.isFinite(raw)) { ignored++; continue }
        const share = Math.max(-reg.rankCap, Math.min(reg.rankCap, raw))
        if (share === 0) continue
        total[at] += share
        applied++
      }
      if (ignored) this.report.add('warnings', { extension: reg.name, hook: 'rank', reason: 'adjustments for ids not in the list, or that are not numbers, were ignored', count: ignored })
      if (applied) {
        moved = true
        this.count(reg.name, 'reordered', applied)
        this.report.add('adjusted', { extension: reg.name, hook: 'rank', reason: `adjusted ${applied} item(s) within a cap of ${reg.rankCap}`, count: applied })
      }
    }
    if (!moved) return [...pool]
    let low = Infinity
    let high = -Infinity
    for (const item of pool) {
      if (!Number.isFinite(item.score)) continue
      low = Math.min(low, item.score)
      high = Math.max(high, item.score)
    }
    // All matched equally: the nudges alone order them.
    const range = high > low ? high - low : high === low ? 1 : 0
    const applied: string[] = []
    // A new score is worked out from the item's place in the range (0 for the
    // weakest, 1 for the strongest), so the weakest lifted by a share and the
    // strongest lowered by the same share meet at exactly the same number.
    const ranked = pool.map((item, i) => {
      const share = Math.max(-highestCap, Math.min(highestCap, total[i]))
      if (share === 0 || range === 0 || !Number.isFinite(item.score)) return { item: { ...item }, was: item.score, i }
      applied.push(`${item.id} ${share > 0 ? '+' : ''}${share}`)
      return { item: { ...item, score: low + ((item.score - low) / range + share) * range }, was: item.score, i }
    })
    if (applied.length) this.runner._log.debug(`[plur] extension rank adjustments (share of the score range): ${applied.join(', ')}`)
    return ranked.sort((a, b) => (b.item.score - a.item.score) || (b.was - a.was) || (a.i - b.i)).map(r => r.item)
  }

  /**
   * Let the `filterServed` hooks remove items. The list that comes back is
   * built only by dropping items from the list that went in, so an item is
   * never added; an id it names that is not in the list is ignored and reported.
   * A hook that throws, is late or answers with something unusable withholds
   * every item for this call.
   */
  async filterServed<T extends ServedItem>(items: readonly T[]): Promise<T[]> {
    let kept = [...items]
    if (!await this.ready()) {
      const policing = this.runner._policing('serve', this.input.remoteOnly === true)
      if (!policing) return kept
      this.count(policing.name, 'failed')
      this.count(policing.name, 'withheld', kept.length)
      this.report.add('refused', { extension: policing.name, hook: 'filterServed', reason: `extension "${policing.name}" has not finished starting; every item was withheld`, count: kept.length })
      return []
    }
    const limit = this.serveLimit()
    for (const reg of this.runner._eligible('filterServed', this.input.remoteOnly === true)) {
      const out = await this.call<FilterServedResult | void>(reg, 'filterServed', kept.map(servedView), limit)
      const answer = out.ok ? out.value : undefined
      const remove = isObject(answer) && answer.remove !== undefined ? stringsOf(answer.remove) : []
      if (!out.ok || remove === undefined) {
        if (out.ok) this.count(reg.name, 'failed')
        this.count(reg.name, 'withheld', kept.length)
        const reason = out.ok ? `extension "${reg.name}": filterServed gave no usable list of ids` : out.reason
        this.report.add('refused', { extension: reg.name, hook: 'filterServed', reason: `${reason}; every item was withheld`, count: kept.length })
        return []
      }
      if (isObject(answer)) this.keepData(reg.name, answer.data)
      if (!remove.length) continue
      const present = new Set(kept.map(item => item.id))
      const known = new Set(remove.filter(id => present.has(id)))
      const unknown = new Set(remove.filter(id => !present.has(id)))
      if (unknown.size) this.report.add('warnings', { extension: reg.name, hook: 'filterServed', reason: 'ids not in the list it was given were ignored', count: unknown.size })
      if (!known.size) continue
      kept = kept.filter(item => !known.has(item.id))
      this.count(reg.name, 'withheld', known.size)
      this.report.add('removed', { extension: reg.name, hook: 'filterServed', reason: boundedReason(isObject(answer) ? answer.reason : undefined), count: known.size })
    }
    return kept
  }
}
