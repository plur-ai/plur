import { lstatSync, mkdirSync } from 'fs'
import { join } from 'path'
import type { Plur } from '../index.js'
import { clientRuntimeAls, extensionWriterAls, ownerReviewAls } from './runtime-state.js'
import { FileAppendLog } from '../append-log.js'
import { withDeadline, DEADLINE_MISSED } from '../deadline.js'
import { readConfig } from '../config.js'
import { approvalsPath } from '../extensions/approvals.js'
import { extensionsSwitchedOff, loadConfiguredExtensions } from '../extensions/loader.js'
import { extensionRecords, extensionsDir } from '../extensions/records.js'
import { ExtensionRefusedError } from '../extensions/report.js'
import { ExtensionLlmError, LLM_PROMPT_MAX_CHARS, LLM_REPLY_MAX_CHARS, takeLlmCall } from '../extensions/llm.js'
import { ExtensionNotAllowedError, memoryAccess, memoryReads, requirePermission } from '../extensions/memory.js'
import { isPlainSegment } from '../extensions/names.js'
import { boundedReason } from '../extensions/report.js'
import { createHookRunner, HOOK_LIMITS, HOOK_TOTALS, noActivity, WORK_LIMITS, type HookRunner, type Registered, type WorkContext } from '../extensions/runner.js'
import { ftsTokenize } from '../fts.js'
import { hasExtensionSlot, knownExtensionNames, withoutExtensionSlots, knownExtensionsPath, readKnownExtensions, rememberExtension, withExtensionSlot } from '../extensions/slots.js'
import type { CoInjection, ExtensionActivity, ExtensionJob, HookContext, ExtensionOperationDefinition, MemoryPair, ExtensionRecords, ExtensionRegistration, ExtensionsResult, ServeOperation, PlurExtension, SetupContext } from '../extensions/types.js'
import type { Engram } from '../schemas/engram.js'
import { logger } from '../logger.js'
import { withAsyncLock } from '../store/async-lock.js'
import type { InjectOptions, RecallOptions } from '../types.js'
import { OWN_READ, SERVE_HOOKS, ServePass, type SearchCall } from './serve-pass.js'
import { heldBy, WritePass, type WriteCaller } from './write-pass.js'
import { isRemoteOnlyQueued } from '../remote-only-rows.js'
import { isStoredPrivate } from '../visibility.js'
import type { UploadLocalResult } from '../types.js'
import type { RankingInfo } from '../hybrid-search.js'
import { generateInjectionId, readCoInjections } from '../history.js'
import type { Requester } from '../serve-rule.js'
import { resolveScopeTarget } from '../store-resolver.js'
import { NO_SESSION } from '../session-scopes.js'
import type { ExtensionCheckResult } from './types.js'

/** How long one extension's `migrate` may take. */
const MIGRATE_LIMIT_MS = 30_000

export interface ExtensionMethods {
  /** @internal */ _extensionHooks(dir?: string): Promise<HookRunner | null>
  /** @internal */ _writePass(caller?: WriteCaller): Promise<WritePass | null>
  /** @internal */ _servePass(operation: ServeOperation, task: string, options: RecallOptions | InjectOptions | undefined, more?: { budget?: number; limit?: number; deadlineAt?: number }): Promise<ServePass | null>
  /** @internal */ _recallThrough<T extends { engrams: Engram[]; ranking?: RankingInfo }>(query: string, options: RecallOptions | undefined, deadlineAt: number | undefined, search: (call: SearchCall<RecallOptions>) => Promise<T>, after: (result: T) => Promise<void>): Promise<T & { injection_id: string; extensions?: ExtensionsResult }>

  /** Filter rows through extensions for non-search reads (list / lookup by id). */
  withoutWithheld(rows: Engram[]): Promise<Engram[]>

  /** Local lookup for mutators (`forget`, etc.); runs no extension so a memory cannot be hidden from being forgotten. */
  findForChange(query: string, options?: { limit?: number }): Promise<Engram[]>

  /** Run declared extension jobs sequentially (all, one extension, or one job). */
  runExtensionJobs(options?: { name?: string; job?: string; scopes?: string[]; hints?: Record<string, unknown> }): Promise<ExtensionJobResult[]>

  /** Invoke a declared extension operation; throws if unavailable or refused. */
  callExtension(name: string, operation: string, args?: Record<string, unknown>, options?: { scopes?: string[]; hints?: Record<string, unknown>; session_id?: string; requester?: Requester }): Promise<unknown>

  /** Notify extensions that a session ended; accepted proposals are saved as drafts. */
  endExtensionSession(event: { summary: string; session_id?: string }): Promise<{ saved: Array<{ extension: string; id: string }>; extensions?: ExtensionsResult }>

  /** Drafts held by extensions for owner review, oldest first. */
  heldDrafts(): Promise<HeldDraft[]>

  /** Release a held draft after owner confirmation (requires `ownerConfirmed: true`). */
  releaseHeldDraft(id: string, options: { ownerConfirmed: boolean }): Promise<{ engram: Engram; delivery?: UploadLocalResult }>

  /** Run extension diagnostic checks (2s per check) for `plur doctor`. */
  extensionChecks(): Promise<ExtensionCheckResult[]>

  /** One-line receipt sections contributed by active extensions. */
  extensionReceiptSections(options?: { session_id?: string }): Promise<Record<string, string>>

  /** Describe active extensions' declared operations and jobs. */
  describeExtensions(): Promise<ExtensionDescription[]>

  /** @internal */ _asExtensionWriter<T>(name: string, fn: () => T): T
  /** @internal */ _countExtensionWork(name: string, what: keyof ExtensionActivity, sessionId?: string): void
  /** @internal */ _countHeldSent(row: Engram): void
  /** @internal */ _withoutExtensionSlots<T>(row: T): T
  /** @internal */ _coInjections(since?: string): CoInjection[]
  /** @internal */ _pairwiseSimilarity(rows: Engram[]): Promise<{ mode: 'cosine' | 'lexical'; pairs: MemoryPair[] }>
  /** @internal */ _workContext(runner: HookRunner, reg: Registered, options: { scopes?: string[]; hints?: Record<string, unknown>; session_id?: string; requester?: Requester }, readOnly?: boolean): WorkContext
  /** @internal */ _storeName(row: Pick<Engram, 'scope'>): string
  /** @internal */ _claimedClient(): { claimedClient?: HookContext['claimedClient'] }
  /** @internal */ _extensionLlm(reg: Registered, prompt: string): Promise<string>

  /** Extension results attached to a saved engram, or undefined. */
  extensionsOf(engram: object): ExtensionsResult | undefined

  /** Wait up to `maxMs` for background extension observers to settle before exit. */
  extensionsSettled(maxMs?: number): Promise<void>

  /** @internal */ _recordExtensionActivity(activity: ReadonlyMap<string, ExtensionActivity>, sessionId?: string): void

  /** Plain-language reasons why configured extensions are not running as of the last load. */
  extensionProblems(): string[]

  /** Count primary-store memories carrying this extension's slot. */
  countExtensionSlots(name: string): Promise<number>

  /** Remove this extension's slot from primary-store memories; returns how many changed. */
  purgeExtensionSlots(name: string): Promise<number>

  /** @internal */ _createHookRunner(extensions: ReadonlyArray<PlurExtension | ExtensionRegistration>): HookRunner | null
  /** @internal */ _recordsOf(extension: string): ExtensionRecords
  /** @internal */ _prepareExtension(extension: PlurExtension, options: Record<string, unknown>, log: SetupContext['log']): void | Promise<void>
}

/** How long one check or receipt section may take. */
const CHECK_MS = 2_000

export interface HeldDraft { id: string; statement: string; scope: string; held_by: string; created_at?: string }

/** The jobs this process is running, by their lock. */
const jobsRunning = new Set<string>()

export interface ExtensionJobResult {
  extension: string
  job: string
  status: 'done' | 'failed' | 'running'
  ms: number
  /** What the job answered, when it answered something. */
  answer?: unknown
  error?: string
}

export interface ExtensionDescription {
  name: string
  version: string
  operations: Array<{ name: string; description?: string }>
  jobs: Array<{ name: string; schedule?: string }>
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/** The jobs an extension declares that can be run: a name and something to run. */
const jobsOf = (e: PlurExtension): ExtensionJob[] =>
  Array.isArray(e.jobs) ? e.jobs.filter(j => isRecord(j) && isPlainSegment(j.name) && typeof j.run === 'function') : []
const operationsOf = (e: PlurExtension): Array<[string, ExtensionOperationDefinition]> =>
  Object.entries(isRecord(e.operations) ? e.operations as Record<string, ExtensionOperationDefinition> : {}).filter(([name, o]) => isPlainSegment(name) && isRecord(o) && typeof o.run === 'function')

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
    const starts = operation === 'inject' && ((options as InjectOptions | undefined)?.session_event === 'start' || (options as InjectOptions | undefined)?.source === 'session_start')
    if (!runner?.has(starts ? [...SERVE_HOOKS, 'sessionStart'] : SERVE_HOOKS, remoteOnly)) return null
    const scopes = options?.scopes
    const session = options?.session_id === NO_SESSION ? undefined : options?.session_id
    const op = runner.begin({
      operation, remoteOnly, totalMs: HOOK_TOTALS.serveMs, actor: this._defaultActor, ...this._claimedClient(), ...(options?.requester ? { requester: options.requester } : {}),
      ...(session ? { session } : {}),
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
    if (starts && !plan.refused) plan.context.unshift(...await op.sessionStart({ task }))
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
      if (options?.track !== false) await after(result as T)
      return { ...result as T, injection_id: generateInjectionId() }
    }
    const pool = pass.wide ? Math.max(limit * 3, 50) : limit
    const { ranking, ...found } = await search({ query: pass.searchText(query), options: { ...pass.narrowed(options), limit: pool }, limit: pool })
    const result = { ...found, engrams: await pass.finishRecall(found.engrams, ranking, options, limit, (found as { mode?: string }).mode) } as T
    const extensions = pass.done()
    if (options?.track !== false) await after(result)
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
    const kept = await pass.keep(list.map(e => ({ id: e.id, statement: e.statement, kind: e.type, store: this._storeName(e), score: 0 })))
    pass.done()
    return list.filter(e => kept.has(e.id))
  },

  async findForChange(query: string, options?: { limit?: number }): Promise<Engram[]> {
    const own: RecallOptions & { [OWN_READ]: true } = { limit: options?.limit ?? 20, remote: false, include_replaced: true, [OWN_READ]: true }
    return await this.recall(query, own)
  },

  async runExtensionJobs(options: { name?: string; job?: string; scopes?: string[]; hints?: Record<string, unknown> } = {}): Promise<ExtensionJobResult[]> {
    this._assertWritable()
    const runner = await this._extensionHooks()
    const ready = runner ? await runner.started(this._remoteOnly !== null) : []
    const wanted = [...ready, ...(runner?.starting(this._remoteOnly !== null) ?? [])].filter(r => options.name === undefined || r.name === options.name)
      .flatMap(reg => jobsOf(reg.extension).filter(j => options.job === undefined || j.name === options.job).map(job => ({ reg, job })))
    const results: ExtensionJobResult[] = []
    mkdirSync(extensionsDir(this.paths.root), { recursive: true, mode: 0o700 })
    for (const { reg, job } of wanted) {
      const asked = job.timeout_ms
      const limitMs = Math.min(typeof asked === 'number' && asked > 0 ? asked : WORK_LIMITS.jobMs, WORK_LIMITS.jobMaxMs)
      const started = performance.now()
      const result = (status: ExtensionJobResult['status'], more: object = {}): void => {
        results.push({ extension: reg.name, job: job.name, status, ms: Math.round(performance.now() - started), ...more })
      }
      if (!ready.includes(reg)) { result('failed', { error: 'the extension is still starting' }); continue }
      let entered = false
      let working: Promise<unknown> | undefined
      const lock = join(extensionsDir(this.paths.root), `.job-${reg.name}-${job.name}`)
      // The lock turns another process away; within this one it would queue.
      if (jobsRunning.has(lock)) { result('running'); continue }
      jobsRunning.add(lock)
      try {
        // A run past its time limit may still be going: its lock is kept until it ends, so no other process starts the job beside it.
        const answer = await new Promise<unknown>((resolve, reject) => void withAsyncLock(lock, async () => {
          entered = true
          let ended = false
          this._countExtensionWork(reg.name, 'ran')
          try {
            return await runner!.work(reg, `job ${job.name}`, limitMs, this._workContext(runner!, reg, options), ctx => job.run(ctx), w => { working = w.then(() => { ended = true }, () => { ended = true }) })
          } catch (err) {
            if (!ended) { reject(err); await working }
            throw err
          }
        }, { acquireTimeout: 500 }).finally(() => { jobsRunning.delete(lock) }).then(resolve, reject))
        result('done', answer === null ? {} : { answer })
      } catch (err) {
        if (!entered) { result('running'); continue }
        this._countExtensionWork(reg.name, 'failed')
        result('failed', { error: boundedReason((err as Error)?.message ?? String(err)) })
      }
    }
    return results
  },

  async callExtension(name: string, operation: string, args: Record<string, unknown> = {}, options: { scopes?: string[]; hints?: Record<string, unknown>; session_id?: string; requester?: Requester } = {}): Promise<unknown> {
    const runner = await this._extensionHooks()
    const reg = (runner ? await runner.started(this._remoteOnly !== null) : []).find(r => r.name === name)
    if (!reg && runner?.starting(this._remoteOnly !== null).some(r => r.name === name)) throw new Error(`Extension "${name}" is still starting. Try again in a moment.`)
    if (!reg) throw new Error(`Extension "${name}" is not running here. See: plur extensions list`)
    const found = operationsOf(reg.extension).find(([o]) => o === operation)
    if (!found) throw new Error(`Extension "${name}" has no operation "${operation}". It has: ${operationsOf(reg.extension).map(([o]) => o).join(', ') || 'none'}`)
    requirePermission(reg, 'operations', 'offer operations')
    if (!isRecord(args)) throw new TypeError('The arguments of an operation are an object.')
    // So it sees the saves and ratings made just before it.
    await this.extensionsSettled()
    this._countExtensionWork(name, 'ran', options.session_id)
    try {
      const asked = found[1].timeout_ms
      const limitMs = Math.min(typeof asked === 'number' && asked > 0 ? asked : WORK_LIMITS.operationMs, WORK_LIMITS.operationMaxMs)
      return await runner!.work(reg, `operation ${operation}`, limitMs, this._workContext(runner!, reg, options), ctx => found[1].run(structuredClone(args), ctx))
    } catch (err) {
      this._countExtensionWork(name, 'failed', options.session_id)
      throw err
    }
  },

  async endExtensionSession({ summary, session_id }: { summary: string; session_id?: string }): Promise<{ saved: Array<{ extension: string; id: string }>; extensions?: ExtensionsResult }> {
    const saved: Array<{ extension: string; id: string }> = []
    const runner = await this._extensionHooks()
    const remoteOnly = this._remoteOnly !== null
    if (!runner?.has(['sessionEnd'], remoteOnly)) return { saved }
    const op = runner.begin({ operation: 'sessionEnd', remoteOnly, actor: this._defaultActor, ...this._claimedClient(), totalMs: HOOK_LIMITS.observerMs, ...(session_id ? { session: session_id } : {}) })
    for (const { reg, propose } of await op.sessionEnd({ summary })) {
      const memory = runner._memory.access(runner._memoryCaller(reg))
      for (const { statement, ...context } of propose) {
        try { saved.push({ extension: reg.name, id: (await memory.learn(statement, context)).id }) } catch (err) { op.noteNotSaved(reg.name, (err as Error).message) }
      }
    }
    this._recordExtensionActivity(op.takeActivity(), session_id)
    const extensions = op.result()
    return { saved, ...(extensions ? { extensions } : {}) }
  },

  async heldDrafts(): Promise<HeldDraft[]> {
    if (this._remoteOnly) return []
    return (await this._loadCached(this.paths.engrams))
      .filter(e => e.status === 'active' && e.commitment === 'draft' && heldBy(e) !== undefined && !isRemoteOnlyQueued(e) && this.mayRead(e))
      .map(e => ({ id: e.id, statement: e.statement, scope: e.scope, held_by: heldBy(e)!, ...(e.created_at ? { created_at: e.created_at } : {}) }))
  },

  async releaseHeldDraft(id: string, options: { ownerConfirmed: boolean }): Promise<{ engram: Engram; delivery?: UploadLocalResult }> {
    this._remoteOnlyRefuseLocalStore('Releasing a held memory (run it outside the remote-only folder)')
    if (options?.ownerConfirmed !== true) throw new Error(`${id} waits for the owner. The owner runs this in a terminal: plur extensions release ${id}`)
    return await ownerReviewAls.run(true, async () => {
      const row = (await this._loadTargeted([id])).find(e => e.id === id)
      if (!row || row.status !== 'active' || row.commitment !== 'draft' || heldBy(row) === undefined) throw new Error(`${id} is not a draft an extension holds. See: plur extensions pending`)
      const engram = await this.updateEngramAsync({ ...row, commitment: 'leaning' })
      if (!engram) throw new Error(`${id} is gone`)
      if (!this._remoteWriteEntry(engram.scope) || isStoredPrivate(engram)) return { engram }
      const { results } = await this.uploadLocal([id])
      return { engram, delivery: results[0] }
    })
  },

  async extensionChecks(): Promise<ExtensionCheckResult[]> {
    const runner = await this._extensionHooks()
    const out: ExtensionCheckResult[] = []
    for (const reg of runner ? await runner.started(this._remoteOnly !== null) : []) {
      for (const check of Array.isArray(reg.extension.checks) ? reg.extension.checks : []) {
        if (!isRecord(check) || typeof check.name !== 'string' || !/^[\w][\w .-]{0,63}$/.test(check.name) || typeof check.run !== 'function') {
          out.push({ extension: reg.name, check: '(unnamed)', status: 'fail', detail: 'a check needs a plain name and a run function' })
          continue
        }
        const said = (status: 'ok' | 'warn' | 'fail', detail?: unknown): void => { out.push({ extension: reg.name, check: check.name, status, ...(typeof detail === 'string' && detail ? { detail: boundedReason(detail) } : {}) }) }
        try {
          const answer = await runner!.work(reg, `check ${check.name}`, CHECK_MS, this._workContext(runner!, reg, {}, true), ctx => check.run(ctx)) as { status?: unknown; detail?: unknown } | null
          const status = answer?.status
          if (status === 'ok' || status === 'warn' || status === 'fail') said(status, answer?.detail)
          else said('fail', 'the check gave no status')
        } catch (err) { said('fail', (err as Error).message) }
      }
    }
    return out
  },

  async extensionReceiptSections(options: { session_id?: string } = {}): Promise<Record<string, string>> {
    const runner = await this._extensionHooks()
    const out: Record<string, string> = {}
    for (const reg of runner ? await runner.started(this._remoteOnly !== null) : []) {
      if (typeof reg.extension.receipt !== 'function') continue
      try {
        const text = await runner!.work(reg, 'receipt', CHECK_MS, this._workContext(runner!, reg, options, true), ctx => reg.extension.receipt!(ctx))
        if (typeof text === 'string' && text.trim()) out[reg.name] = boundedReason(text.replace(/[\p{Cc}\p{Cf}]/gu, ' '))
      } catch (err) { out[reg.name] = boundedReason((err as Error).message) }
    }
    return out
  },

  async describeExtensions(): Promise<ExtensionDescription[]> {
    const runner = await this._extensionHooks()
    return (runner ? await runner.started(this._remoteOnly !== null) : []).map(({ name, extension }) => ({
      name,
      version: extension.version,
      operations: operationsOf(extension).map(([o, d]) => ({ name: o, ...(typeof d.description === 'string' ? { description: boundedReason(d.description) } : {}) })),
      jobs: jobsOf(extension).map(j => ({ name: j.name, ...(typeof j.schedule === 'string' ? { schedule: boundedReason(j.schedule) } : {}) })),
    }))
  },

  _asExtensionWriter<T>(name: string, fn: () => T): T {
    return extensionWriterAls.run(name, fn)
  },

  _countExtensionWork(name: string, what: keyof ExtensionActivity, sessionId?: string): void {
    this._recordExtensionActivity(new Map([[name, { ...noActivity(), [what]: 1 }]]), sessionId)
  },

  _withoutExtensionSlots<T>(row: T): T {
    return withoutExtensionSlots(row, knownExtensionNames(this.paths.root))
  },

  _coInjections(since?: string): CoInjection[] {
    const from = since === undefined ? -Infinity : Date.parse(since)
    if (Number.isNaN(from)) throw new Error(`coInjections: since ${JSON.stringify(since)} is not a date`)
    return readCoInjections(this.paths.root).events.filter(e => Date.parse(e.timestamp) >= from).map(e => ({
      injectionId: e.injection_id, timestamp: e.timestamp, ids: e.data.ids, ...(e.data.session_id ? { session: e.data.session_id } : {}),
    }))
  },

  async _pairwiseSimilarity(rows: Engram[]): Promise<{ mode: 'cosine' | 'lexical'; pairs: MemoryPair[] }> {
    const { engramVectors, cosineSimilarity } = await import('../embeddings.js')
    const { vectors } = this._remoteOnly ? { vectors: new Map<string, Float32Array>() } : await engramVectors(rows, this.paths.root, { embedMissing: true, disabled: this._embeddingsDisabled })
    const cosine = rows.length > 0 && rows.every(e => vectors.has(e.id))
    const words = new Map(cosine ? [] : rows.map(e => [e.id, new Set(ftsTokenize(e.statement))]))
    const pairs: MemoryPair[] = []
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        const [a, b] = [rows[i].id, rows[j].id]
        let score: number
        if (cosine) score = Math.max(0, Math.min(1, cosineSimilarity(vectors.get(a)!, vectors.get(b)!)))
        else {
          const [x, y] = [words.get(a)!, words.get(b)!]
          const shared = [...x].filter(w => y.has(w)).length
          score = x.size + y.size > 0 ? shared / (x.size + y.size - shared) : 0
        }
        pairs.push({ a, b, score })
      }
    }
    return { mode: cosine ? 'cosine' : 'lexical', pairs }
  },

  _workContext(runner: HookRunner, reg: Registered, options: { scopes?: string[]; hints?: Record<string, unknown>; session_id?: string; requester?: Requester }, readOnly = false): WorkContext {
    const caller = runner._memoryCaller(reg, options.scopes, options.requester)
    const writing = (): never => { throw new ExtensionNotAllowedError(reg.name, 'save or change memories, or call a model, in a check') }
    const { scopes, hints, session_id } = options
    return {
      ...(scopes ? { scopes: Object.freeze([...scopes]) } : {}),
      ...(this._defaultActor ? { actor: this._defaultActor } : {}),
      ...this._claimedClient(),
      hints: Object.freeze({ ...hints }),
      remoteOnly: this._remoteOnly !== null,
      ...(session_id ? { session: session_id } : {}),
      memory: readOnly ? { ...runner._memory.reads(caller), learn: writing, update: writing, noteContradiction: writing } : runner._memory.access(caller),
      llm: readOnly ? async () => writing() : prompt => this._extensionLlm(reg, prompt),
    }
  },

  _countHeldSent(row: Engram): void {
    const by = row.commitment === 'draft' ? heldBy(row) : undefined
    if (by) this._countExtensionWork(by, 'sent_for_review')
  },

  _storeName(row: Pick<Engram, 'scope'>): string {
    const marks = row as { _pack?: unknown; _storeScope?: unknown; pack?: unknown }
    if (typeof marks._pack === 'string') return `pack:${marks._pack}`
    if (typeof marks.pack === 'string' && marks.pack.length > 0) return `pack:${marks.pack}`
    if (typeof marks._storeScope === 'string') return marks._storeScope
    const target = resolveScopeTarget(row.scope, this.config.stores ?? [])
    return (target.kind === 'remote' || target.kind === 'local') && target.entry ? target.entry.scope : 'primary'
  },

  _claimedClient(): { claimedClient?: HookContext['claimedClient'] } {
    const client = (this.constructor as typeof Plur)._clientRuntime.getStore()
    return client?.plur._runtime === this._runtime ? { claimedClient: Object.freeze({ ...client.runtime }) } : {}
  },

  async _extensionLlm(reg: Registered, prompt: string): Promise<string> {
    requirePermission(reg, 'model-calls', 'call a model')
    const refuse = (code: ExtensionLlmError['code'], why: string): never => { throw new ExtensionLlmError(code, reg.name, why) }
    if (this._remoteOnly) refuse('no_model', 'this folder sends no text to a model')
    const llm = this._extensionLlmFunction
    if (!llm) return refuse('no_model', 'the host supplies no model')
    if (typeof prompt !== 'string' || prompt.length > LLM_PROMPT_MAX_CHARS) refuse('too_large', `a prompt is a text of at most ${LLM_PROMPT_MAX_CHARS} characters`)
    if (!takeLlmCall(this.paths.root, reg.name, reg.llmCallsPerDay, this._now())) refuse('budget', `its ${reg.llmCallsPerDay} model calls for today are used up`)
    const reply = await llm(prompt)
    if (typeof reply !== 'string' || reply.length > LLM_REPLY_MAX_CHARS) return refuse('too_large', 'the model answered with too much, or not with text')
    return reply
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
    if (extensionsSwitchedOff()) return null
    if (!this._configExtensions) return this._hooks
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
    const root = this._root
    return createHookRunner(extensions, {
      detachFrom: [clientRuntimeAls, extensionWriterAls],
      memory: { reads: caller => memoryReads(root, caller), access: caller => memoryAccess(root, caller) },
      home: this.paths.root,
      records: name => root._recordsOf(name),
      prepare: (extension, options, log) => root._prepareExtension(extension, options, log),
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
      const ctx = { extension: { name, version, options }, home: this.paths.root, log, records: this._recordsOf(name) }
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
