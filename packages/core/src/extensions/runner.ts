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
import type { Requester } from '../serve-rule.js'
import type { MemoryCaller } from './memory.js'
import { extensionNameProblem } from './names.js'
import {
  CONTEXT_MAX_CHARS, errorText, HookOperation, INCLUDE_MAX, isObject, noActivity,
  PROPOSALS_MAX, type ExtensionContextBlock, type OperationInput, type ServePlan, type WriteDecision,
} from './operation.js'
import type { ExtensionPermission } from './package-tree.js'
import { policesOf, policyStandIn, registeredHooks, switchedOff } from './policy-fallback.js'
import { unwritable } from './records.js'
import type {
  ExtensionMemory, ExtensionMemoryReads, ExtensionRecords, ExtensionRegistration,
  HookContext, HookName, JobContext, PlurExtension,
} from './types.js'

export {
  CONTEXT_MAX_CHARS, HookOperation, INCLUDE_MAX, noActivity, PROPOSALS_MAX,
  type ExtensionContextBlock, type OperationInput, type ServePlan, type WriteDecision,
}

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

/** How far a `rank` hook may move an item when its registration names no cap. */
export const DEFAULT_RANK_CAP = 0.5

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
