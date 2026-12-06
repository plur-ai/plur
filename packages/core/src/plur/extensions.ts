import { lstatSync } from 'fs'
import { Plur } from '../index.js'
import { FileAppendLog } from '../append-log.js'
import { withDeadline, DEADLINE_MISSED } from '../deadline.js'
import { readConfig } from '../config.js'
import { approvalsPath } from '../extensions/approvals.js'
import { extensionsSwitchedOff, loadConfiguredExtensions } from '../extensions/loader.js'
import { extensionRecords, extensionsDir } from '../extensions/records.js'
import { ExtensionRefusedError } from '../extensions/refused.js'
import { createHookRunner, HOOK_LIMITS, HOOK_TOTALS, type HookRunner } from '../extensions/runner.js'
import { hasExtensionSlot, knownExtensionsPath, readKnownExtensions, rememberExtension, withExtensionSlot } from '../extensions/slots.js'
import type { ExtensionActivity, ExtensionRecords, ExtensionRegistration, ExtensionsResult, ServeOperation, PlurExtension, SetupContext } from '../extensions/types.js'
import type { Engram } from '../schemas/engram.js'
import { logger } from '../logger.js'
import { withAsyncLock } from '../store/async-lock.js'
import type { InjectOptions, RecallOptions } from '../types.js'
import { OWN_READ, SERVE_HOOKS, ServePass, type SearchCall } from './serve-pass.js'
import { WritePass, type WriteCaller } from './write-pass.js'
import type { RankingInfo } from '../hybrid-search.js'
import { generateInjectionId } from '../history.js'
import { NO_SESSION } from '../session-scopes.js'

/** How long one extension's `migrate` may take. */
const MIGRATE_LIMIT_MS = 30_000

export interface ExtensionMethods {
  /**
   * The hook runner for an operation in `dir`, loading the configured
   * extensions the first time one is needed. Null when there are none, and in
   * a folder where memory is off or undecided, where nothing is loaded. A
   * change to config.yaml or to the approvals takes effect on the next call.
   */
  /** @internal */ _extensionHooks(dir?: string): Promise<HookRunner | null>

  /** The extensions to ask and tell about one save, or null when there are none. Taken before the store lock. */
  /** @internal */ _writePass(caller?: WriteCaller): Promise<WritePass | null>

  /**
   * The extensions around one search or injection, after `beforeServe`, or
   * null when none takes part. Throws when one refuses the call.
   */
  /** @internal */ _servePass(operation: ServeOperation, task: string, options: RecallOptions | InjectOptions | undefined, more?: { budget?: number; limit?: number; deadlineAt?: number }): Promise<ServePass | null>

  /**
   * Run one search with the extensions around it. `search` gets the text,
   * options and limit to search with; `after` is the bookkeeping for what is
   * really answered. Adds `injection_id`, and `extensions` when one did something.
   */
  /** @internal */ _recallThrough<T extends { engrams: Engram[]; ranking?: RankingInfo }>(query: string, options: RecallOptions | undefined, deadlineAt: number | undefined, search: (call: SearchCall<RecallOptions>) => Promise<T>, after: (result: T) => Promise<void>): Promise<T & { injection_id: string; extensions?: ExtensionsResult }>

  /**
   * The rows of a list or a lookup by id that extensions let an agent see. For
   * a surface that hands an agent memories it did not search for. A policy
   * extension that cannot decide withholds them all.
   */
  withoutWithheld(rows: Engram[]): Promise<Engram[]>

  /**
   * Local memories matching `query`, for code about to change or remove one.
   * No extension takes part: an extension cannot hide a memory from its owner
   * forgetting it.
   */
  findForChange(query: string, options?: { limit?: number }): Promise<Engram[]>

  /** What extensions returned for a save, or undefined. */
  extensionsOf(engram: object): ExtensionsResult | undefined

  /** Wait, at most `maxMs`, for observers still running: for a process about to exit. */
  extensionsSettled(maxMs?: number): Promise<void>

  /** Keep what extensions did for the receipt: counts and a session id, no memory text. Best effort. */
  /** @internal */ _recordExtensionActivity(activity: ReadonlyMap<string, ExtensionActivity>, sessionId?: string): void

  /** Why configured extensions are not running, one plain line each, as of the last load. */
  extensionProblems(): string[]

  /** How many memories of the primary store carry this extension's slot. */
  countExtensionSlots(name: string): Promise<number>

  /** Remove this extension's slot from every memory of the primary store; returns how many had one. */
  purgeExtensionSlots(name: string): Promise<number>

  /** @internal */ _createHookRunner(extensions: ReadonlyArray<PlurExtension | ExtensionRegistration>): HookRunner | null
  /** @internal */ _recordsOf(extension: string): ExtensionRecords
  /** @internal */ _prepareExtension(extension: PlurExtension, options: Record<string, unknown>, log: SetupContext['log']): void | Promise<void>
}

const stampOf = (path: string): string => {
  const s = lstatSync(path, { throwIfNoEntry: false, bigint: true })
  return s ? `${s.mtimeNs}:${s.size}:${s.ino}` : '-'
}

export const extensionMethods: ExtensionMethods & ThisType<Plur> = {
  async _writePass(caller: WriteCaller = {}): Promise<WritePass | null> {
    if (!this._hooks && !this._configExtensions) return null
    const runner = await this._extensionHooks()
    return runner?.has(['beforeWrite', 'afterWrite', 'outcome'], this._remoteOnly !== null) ? new WritePass(this, runner, caller) : null
  },

  async _servePass(operation: ServeOperation, task: string, options: RecallOptions | InjectOptions | undefined, more?: { budget?: number; limit?: number; deadlineAt?: number }): Promise<ServePass | null> {
    if (!this._hooks && !this._configExtensions) return null
    if ((options as { [OWN_READ]?: true } | undefined)?.[OWN_READ]) return null
    const runner = await this._extensionHooks()
    const remoteOnly = this._remoteOnly !== null
    if (!runner?.has(SERVE_HOOKS, remoteOnly)) return null
    const scopes = options?.scopes
    const op = runner.begin({
      operation, remoteOnly, totalMs: HOOK_TOTALS.serveMs, actor: this._defaultActor,
      ...(scopes ? { scopes } : {}),
      ...(options?.hints ? { hints: options.hints } : {}),
      ...(more?.deadlineAt !== undefined && Number.isFinite(more.deadlineAt) ? { deadlineAt: more.deadlineAt } : {}),
    })
    const plan = await op.beforeServe({
      operation, task,
      ...(scopes ? { scopes } : {}),
      ...(more?.limit !== undefined ? { limit: more.limit } : {}),
      ...(more?.budget !== undefined ? { budget: more.budget } : {}),
    })
    const session = operation === 'inject' ? (options as InjectOptions | undefined)?.session_id : (options as RecallOptions | undefined)?.session_id
    const pass = new ServePass(this, op, plan, operation, task, { rank: runner.has(['rank'], remoteOnly), filter: runner.has(['filterServed'], remoteOnly), after: runner.has(['afterServe'], remoteOnly) }, session)
    if (plan.refused) {
      throw new ExtensionRefusedError(plan.refused.extension, 'search', plan.refused.reason, pass.done())
    }
    return pass
  },

  async _recallThrough<T extends { engrams: Engram[]; ranking?: RankingInfo }>(query: string, options: RecallOptions | undefined, deadlineAt: number | undefined, search: (call: SearchCall<RecallOptions>) => Promise<T>, after: (result: T) => Promise<void>): Promise<T & { injection_id: string; extensions?: ExtensionsResult }> {
    const limit = options?.limit ?? 20
    const pass = await this._servePass('recall', query, options, { limit, deadlineAt })
    if (!pass) {
      const { ranking: _ranking, ...result } = await search({ query, options, limit })
      await after(result as T)
      return { ...result as T, injection_id: generateInjectionId() }
    }
    const pool = pass.wide ? Math.max(limit * 3, 50) : limit
    const { ranking, ...found } = await search({ query: pass.searchText(query), options: { ...pass.narrowed(options), limit: pool }, limit: pool })
    const result = { ...found, engrams: await pass.finishRecall(found.engrams, ranking, options, limit) } as T
    const extensions = pass.done()
    await after(result)
    return { ...result, injection_id: pass.injectionId, ...(extensions ? { extensions } : {}) }
  },

  async withoutWithheld(rows: Engram[]): Promise<Engram[]> {
    if (rows.length === 0) return rows
    let pass: ServePass | null
    try { pass = await this._servePass('recall', '', undefined) } catch (err) {
      if (err instanceof ExtensionRefusedError) return []
      throw err
    }
    if (!pass) return rows
    const permitted = pass.plan.scopes
    const list = rows.filter(e => pass.matches(e) && (permitted === undefined || permitted.includes(e.scope)))
    const kept = await pass.keep(list.map(e => ({ id: e.id, statement: e.statement, kind: e.type, score: 0 })))
    pass.done()
    return list.filter(e => kept.has(e.id))
  },

  async findForChange(query: string, options?: { limit?: number }): Promise<Engram[]> {
    const own: RecallOptions & { [OWN_READ]: true } = { limit: options?.limit ?? 20, remote: false, include_replaced: true, [OWN_READ]: true }
    return await this.recall(query, own)
  },

  extensionsOf(engram: object): ExtensionsResult | undefined {
    return this._extensionResults.get(engram)
  },

  async extensionsSettled(maxMs = HOOK_LIMITS.observerMs): Promise<void> {
    if (this._observing.size > 0) await withDeadline(Promise.all(this._observing), maxMs)
  },

  _recordExtensionActivity(activity: ReadonlyMap<string, ExtensionActivity>, sessionId?: string): void {
    if (this._readonly || activity.size === 0) return
    const session = sessionId && sessionId !== NO_SESSION ? sessionId : this.openSession?.()
    for (const [name, counts] of activity) {
      try {
        this._appendHistory({
          event: 'extension_activity',
          engram_id: '',
          timestamp: this._now().toISOString(),
          data: { extension_id: name, ...counts, ...(session ? { session_id: session } : {}) },
        })
      } catch { /* a count for a report, not a reason to fail the operation */ }
    }
  },

  async _extensionHooks(dir?: string): Promise<HookRunner | null> {
    if (!this._configExtensions) return this._hooks
    if (extensionsSwitchedOff()) return null
    const config = stampOf(this.paths.config)
    const approvals = stampOf(approvalsPath(this.paths.root))
    if (config === '-' && approvals === '-') return null
    // Nothing configured: known from the two files alone, before any folder is looked at.
    if (this._noExtensions !== `${config}|${approvals}`) {
      const { config: read, issues, status } = readConfig(this.paths.config)
      const none = status !== 'unreadable' && !read.extensions?.length && !issues.some(i => /^extensions\b/.test(i.key))
      this._noExtensions = none ? `${config}|${approvals}` : null
    }
    if (this._noExtensions) return null
    // The folder this call is bound to (the MCP server's workspace is not its
    // working directory), else the one named or the working directory.
    const bound = dir === undefined ? this._folderMode() : undefined
    let mode: string
    try { mode = bound ?? this.resolveFolderPolicy(dir ?? process.cwd(), { readOnly: true }).mode } catch { mode = 'ask' }
    if (mode !== 'on' && mode !== 'remote-only') return null
    const remoteOnly = mode === 'remote-only' || this._remoteOnly !== null
    const key = `${config}|${approvals}|${remoteOnly}`
    if (this._configHooks?.key !== key) {
      const state = { key, problems: [] as string[], runner: Promise.resolve<HookRunner | null>(null) }
      state.runner = (async () => {
        const loaded = await loadConfiguredExtensions(this.paths.root, { remoteOnly, timeoutMs: HOOK_LIMITS.observerMs })
        state.problems.push(...loaded.problems)
        for (const line of loaded.problems) logger.warning(`[plur] ${line}`)
        return this._createHookRunner(loaded.registrations)
      })()
      this._configHooks = state
    }
    return await this._configHooks.runner
  },

  extensionProblems(): string[] {
    return [...(this._configHooks?.problems ?? [])]
  },

  _createHookRunner(extensions: ReadonlyArray<PlurExtension | ExtensionRegistration>): HookRunner | null {
    // Hooks run outside the request's client-runtime scope, so a write an
    // extension starts later is not recorded as the calling client's. They keep
    // the folder binding of the call they run in: what an extension derives
    // from a remote-only folder's memory stays under that folder's rule.
    return createHookRunner(extensions, {
      detachFrom: [Plur._clientRuntime],
      records: name => this._recordsOf(name),
      prepare: (extension, options, log) => this._prepareExtension(extension, options, log),
    })
  },

  _recordsOf(extension: string): ExtensionRecords {
    this._extensionLog ??= new FileAppendLog(extensionsDir(this.paths.root))
    return extensionRecords(this._extensionLog, extension, { now: () => this._now(), remoteOnly: () => this._remoteOnly !== null })
  },

  _prepareExtension(extension: PlurExtension, options: Record<string, unknown>, log: SetupContext['log']): void | Promise<void> {
    const { root } = this.paths
    const { name, version } = extension
    const last = readKnownExtensions(root)[name]?.version
    if (last === version) return
    if (last === undefined || typeof extension.migrate !== 'function') {
      // Remembered so that its slots on memories are known for what they are.
      try { rememberExtension(root, name, version) } catch (err) { log.warn(`could not note its version: ${(err as Error).message}`) }
      return
    }
    return withAsyncLock(knownExtensionsPath(root), async () => {
      // Another process may have migrated while this one waited.
      const from = readKnownExtensions(root)[name]?.version
      if (from === undefined || from === version) return
      const ctx = { extension: { name, version, options }, log, records: this._recordsOf(name) }
      const run = (async () => { await extension.migrate!(from, ctx) })()
      run.catch(() => {})
      if (await withDeadline(run, MIGRATE_LIMIT_MS) === DEADLINE_MISSED) throw new Error(`migrate from ${from} missed its ${MIGRATE_LIMIT_MS} ms time limit`)
      rememberExtension(root, name, version)
    }, { acquireTimeout: MIGRATE_LIMIT_MS + 5_000 })
  },

  async countExtensionSlots(name: string): Promise<number> {
    this._remoteOnlyRefuseLocalStore('Looking for extension data on personal memories (run it outside the remote-only folder)')
    return (await this._primaryStore.load()).filter(e => hasExtensionSlot(e, name)).length
  },

  async purgeExtensionSlots(name: string): Promise<number> {
    this._assertWritable()
    this._remoteOnlyRefuseLocalStore('Removing extension data from personal memories (run it outside the remote-only folder)')
    return await this._withStoreLock(this.paths.engrams, async () => {
      const changed: Engram[] = []
      const corpus = (await this._primaryStore.load()).map(e => {
        if (!hasExtensionSlot(e, name)) return e
        const next = withExtensionSlot(e, name, undefined)
        changed.push(next)
        return next
      })
      await this._updateEngrams(corpus, changed)
      for (const e of changed) {
        this._appendHistory({ event: 'engram_updated', engram_id: e.id, timestamp: this._now().toISOString(), data: { changed: ['structured_data'], cause: 'extension-purge', extension: name } })
      }
      return changed.length
    })
  },
}
