import { semanticModelState } from '../embeddings.js'
import type { LoadedPack } from '../engrams.js'
import { ExtensionRefusedError } from '../extensions/report.js'
import { generateInjectionId } from '../history.js'
import type { Plur } from '../index.js'
import { DEGRADED_MESSAGES, injectDegradedState } from './runtime-state.js'
import type { InternalInjectionResult } from '../inject.js'
import { buildInjectionQuery, type UnifiedResult } from '../inject-unified.js'
import { finishExtensionInjection, formatInjection } from '../injection/format.js'
import {
  buildStoreInjectionPool,
  computeCorpusMeaningBoosts,
  selectUnifiedInjection,
  type StoreInjectionPool,
  type StoreRanking,
} from '../injection/pool.js'
import { logger } from '../logger.js'
import type { RemoteOnlyStatus } from '../remote-only.js'
import { isRemoteRecallDisabled, settleBy, type RemoteRecallResult } from '../remote-recall.js'
import { DEFAULT_INJECTION_BUDGET, resolveInjectionOverhaul } from '../schemas/config.js'
import type { Engram } from '../schemas/engram.js'
import type { StorageAdapter } from '../storage-adapter.js'
import { resolveScopeTarget } from '../store-resolver.js'
import { normalizeEndpointUrl } from '../store/remote-store.js'
import type { DegradedReason, InjectionResult, InjectOptions } from '../types.js'
import type { ServePass } from './serve-pass.js'

export type { StoreRanking, StoreInjectionPool } from '../injection/pool.js'

export interface InjectionMethods {
  /** Scored injection within token budget (BM25 only). Returns formatted strings. */
  inject(task: string, options?: InjectOptions): Promise<InjectionResult>

  /** @internal Remote-only status: when the team server did not serve a read, never silently falls back to personal store. */
  _remoteOnlyStatus(remote: RemoteRecallResult | null | undefined): RemoteOnlyStatus

  /** Scored injection with embedding boost when available. Falls back to BM25 if embeddings not installed. */
  injectHybrid(task: string, options?: InjectOptions): Promise<InjectionResult>

  /** @internal */
  _corpusMeaningBoosts(query: string, options: InjectOptions | undefined, unifiedSelection: boolean, signal: AbortSignal | undefined, deadlineAt: number | undefined): Promise<Map<string, number> | undefined>

  /** @internal */
  _formatInjection(task: string, options?: InjectOptions, embeddingBoosts?: Map<string, number>, remote?: { engrams: Engram[]; boosts: Map<string, number> }, deadlineAt?: number, intentTask?: string, pass?: ServePass | null): Promise<InjectionResult>

  /** @internal */
  _injectionMode(options?: InjectOptions): 'legacy' | 'unified'

  /** Resolved injection settings with defaults applied (e.g. `query_min_terms` for adapters). */
  injectionSettings(): ReturnType<typeof resolveInjectionOverhaul>

  /** @internal */
  _selectUnified(task: string, options: InjectOptions | undefined, engrams: Engram[], packs: LoadedPack[], budget: number, meaning: Map<string, number> | undefined, deadlineAt: number | undefined, intentTask?: string, storeRanking?: StoreRanking, pass?: ServePass | null): Promise<UnifiedResult>

  /** @internal */
  _refusedInjection(err: unknown): InjectionResult

  /** @internal */
  _finishInjection(pass: ServePass, result: InternalInjectionResult, included: Engram[], options: InjectOptions | undefined, budget: number, contextTokens: number, meaning: ReadonlyMap<string, number> | undefined): Promise<{ result: InternalInjectionResult; context: string[] }>

  /** @internal */
  _injectionStore(): StorageAdapter | null

  /** @internal */
  _storeInjectionPool(store: StorageAdapter, query: string, options: InjectOptions | undefined, budget: number, semantic: boolean, deadlineAt: number | undefined): Promise<StoreInjectionPool | null>
}

interface SemanticLegOutcome {
  boosts: Map<string, number> | undefined
  embedFailure: string | null
  semanticComplete: boolean
  modelMissing: boolean
}

async function runSemanticLeg(
  plur: Plur,
  query: string,
  local: InjectOptions | undefined,
  unifiedSelection: boolean,
  storePath: boolean,
  deadlineAt: number,
): Promise<SemanticLegOutcome> {
  let embeddingBoosts: Map<string, number> | undefined
  let embedFailure: string | null = null
  const semanticAbort = new AbortController()
  /** The model is not on disk: keyword only, never a download. */
  let modelMissing = false

  const semanticLeg = async (): Promise<void> => {
    if (plur._remoteOnly || plur._embeddingsDisabled) return
    if (await semanticModelState() === 'missing') { modelMissing = true; return }
    if (storePath) { embeddingBoosts = new Map(); return }
    try {
      embeddingBoosts = await plur._corpusMeaningBoosts(query, local, unifiedSelection, semanticAbort.signal, deadlineAt)
    } catch (err) {
      embedFailure = (err as Error)?.message ?? String(err)
      logger.warning(`[plur] injectHybrid: embeddings failed (${embedFailure}) — keyword-only injection.`)
    }
  }

  const semantic = await settleBy(semanticLeg(), deadlineAt)
  const semanticComplete = semantic.done && !modelMissing
  if (!semanticComplete) {
    plur._maybeFillEmbeddingCache()
    semanticAbort.abort()
    embeddingBoosts = undefined
  }
  return { boosts: embeddingBoosts, embedFailure, semanticComplete, modelMissing }
}

function applyHybridStatus(
  plur: Plur,
  result: InjectionResult,
  semanticComplete: boolean,
  modelMissing: boolean,
  embedFailure: string | null,
  st: ReturnType<Plur['embedderStatus']>,
): InjectionResult {
  if (!semanticComplete) {
    if (st.disabled) {
      result.mode = 'bm25-only'
    } else {
      const reason: DegradedReason = modelMissing ? 'embedding_model_missing' : 'semantic_deadline'
      result.mode = 'hybrid-degraded'
      result.embedder_error = DEGRADED_MESSAGES[reason]
      result.degraded_reason = reason
    }
    return result
  }
  if (embedFailure) {
    result.mode = 'hybrid-degraded'
    result.embedder_error = embedFailure
    if (!injectDegradedState.logged) {
      injectDegradedState.logged = true
      logger.warning(`[plur] injectHybrid: embedder unavailable (${embedFailure}) — injecting by keyword match only.`)
    }
  } else if (result.mode !== 'hybrid-degraded') {
    result.mode = st.disabled ? 'bm25-only' : 'hybrid'
  }
  return result
}

export const injectionMethods: InjectionMethods & ThisType<Plur> = {
  async inject(task: string, options?: InjectOptions): Promise<InjectionResult> {
    let pass: ServePass | null
    try { pass = await this._servePass('inject', task, options, { budget: options?.budget ?? this.config.injection_budget ?? DEFAULT_INJECTION_BUDGET }) } catch (err) { return this._refusedInjection(err) }
    const callerQuery = buildInjectionQuery(task, options?.query_context)
    const query = pass ? pass.searchText(callerQuery) : callerQuery
    const local = pass ? pass.narrowed(options) : options
    if (this._remoteOnly) {
      const deadlineAt = this._recallDeadlineAt(options)
      const remotePromise = this._startRemoteRecall(task, {
        scope: options?.scope,
        scopes: options?.scopes,
        // The workspace dial scope for a no-session read is never recorded as a session.
        session: options?.session_id,
        defaultScope: options?.defaultScope,
        remote: options?.remote,
        remote_timeout_ms: options?.remote_timeout_ms,
      }, deadlineAt)
      const { result: remoteResult, report } = await this._awaitRemote(remotePromise, deadlineAt)
      const remote = this._remoteInjectCandidates(remoteResult, local)
      const result = await this._formatInjection(query, local, undefined, remote, deadlineAt, task, pass)
      result.remote = report
      result.remote_only = this._remoteOnlyStatus(remoteResult)
      if (query !== task) result.query = query
      return result
    }
    const result = await this._formatInjection(query, local, undefined, undefined, undefined, task, pass)
    if (query !== task) result.query = query
    return result
  },

  _remoteOnlyStatus(remote: RemoteRecallResult | null | undefined): RemoteOnlyStatus {
    const ro = this._remoteOnly!
    const base = { folder: ro.folder, scope: ro.scope }
    if (!ro.scope) return { ...base, served: false, reason: 'no-scope' }
    const target = resolveScopeTarget(ro.scope, this.config.stores ?? [])
    const store = target.kind === 'remote' && target.writable ? target.entry : undefined
    if (!store?.url) return { ...base, served: false, reason: 'no-store' }
    let host = store.url
    try { host = new URL(store.url).host } catch { /* keep as configured */ }
    if (!remote) return { ...base, host, served: false, reason: isRemoteRecallDisabled() ? 'disabled' : 'not-dialled' }
    const key = normalizeEndpointUrl(store.url)
    const outcome = remote.outcomes.find(o => normalizeEndpointUrl(o.url) === key)
    if (!outcome) return { ...base, host, served: false, reason: 'not-dialled' }
    return outcome.state === 'ok' ? { ...base, host, served: true } : { ...base, host, served: false, reason: outcome.state }
  },

  async injectHybrid(task: string, options?: InjectOptions): Promise<InjectionResult> {
    const deadlineAt = this._recallDeadlineAt(options)
    let pass: ServePass | null
    try { pass = await this._servePass('inject', task, options, { budget: options?.budget ?? this.config.injection_budget ?? DEFAULT_INJECTION_BUDGET, deadlineAt }) } catch (err) { return this._refusedInjection(err) }
    const local = pass ? pass.narrowed(options) : options
    const callerQuery = buildInjectionQuery(task, options?.query_context)
    const query = pass ? pass.searchText(callerQuery) : callerQuery
    const remotePromise = this._startRemoteRecall(task, {
      scope: options?.scope,
      scopes: options?.scopes,
      session: options?.dial_session ?? options?.session_id,
      defaultScope: options?.defaultScope,
      remote: options?.remote,
      remote_timeout_ms: options?.remote_timeout_ms,
      remote_project: options?.remote_project,
    }, deadlineAt)

    const unifiedSelection = this._injectionMode(options) === 'unified'
    const storePath = this._injectionStore() !== null
    const { boosts, semanticComplete, modelMissing, embedFailure: legFailure } =
      await runSemanticLeg(this, query, local, unifiedSelection, storePath, deadlineAt)
    let embedFailure = legFailure
    // Embeddings the user turned off are never flagged as a degraded injection.
    let st = this.embedderStatus()
    if (semanticComplete && !embedFailure && !st.disabled && !st.available) embedFailure = st.lastError ?? 'embedder unavailable'

    const { result: remoteResult, report } = await this._awaitRemote(remotePromise, deadlineAt)
    const remote = this._remoteInjectCandidates(remoteResult, local)
    const result = await this._formatInjection(query, local, boosts, remote, deadlineAt, task, pass)
    if (storePath) {
      st = this.embedderStatus()
      if (semanticComplete && !embedFailure && !st.disabled && !st.available) embedFailure = st.lastError ?? 'embedder unavailable'
    }
    if (query !== task) result.query = query
    result.remote = report
    if (this._remoteOnly) result.remote_only = this._remoteOnlyStatus(remoteResult)
    const storeCut = storePath && result.degraded_reason === 'semantic_deadline'
    result.results_complete = semanticComplete && !storeCut && (report.state === 'ok' || report.state === 'not_dialed')
    return applyHybridStatus(this, result, semanticComplete, modelMissing, embedFailure, st)
  },

  async _corpusMeaningBoosts(query: string, options: InjectOptions | undefined, unifiedSelection: boolean, signal: AbortSignal | undefined, deadlineAt: number | undefined): Promise<Map<string, number> | undefined> {
    return computeCorpusMeaningBoosts(this, query, options, unifiedSelection, signal, deadlineAt)
  },

  async _formatInjection(task: string, options?: InjectOptions, embeddingBoosts?: Map<string, number>, remote?: { engrams: Engram[]; boosts: Map<string, number> }, deadlineAt?: number, intentTask?: string, pass?: ServePass | null): Promise<InjectionResult> {
    return formatInjection(this, task, options, embeddingBoosts, remote, deadlineAt, intentTask, pass)
  },

  _refusedInjection(err: unknown): InjectionResult {
    if (!(err instanceof ExtensionRefusedError)) throw err
    return {
      directives: '', constraints: '', consider: '', count: 0, tokens_used: 0, injected_ids: [],
      injection_id: generateInjectionId(),
      warnings: [`No memory was loaded. ${err.message}`],
      ...(err.extensions ? { extensions: err.extensions } : {}),
    }
  },

  async _finishInjection(pass: ServePass, result: InternalInjectionResult, included: Engram[], options: InjectOptions | undefined, budget: number, contextTokens: number, meaning: ReadonlyMap<string, number> | undefined): Promise<{ result: InternalInjectionResult; context: string[] }> {
    return finishExtensionInjection(this, pass, result, included, options, budget, contextTokens, meaning)
  },

  _injectionMode(options?: InjectOptions): 'legacy' | 'unified' {
    return options?.mode ?? resolveInjectionOverhaul(this.config).mode
  },

  injectionSettings(): ReturnType<typeof resolveInjectionOverhaul> {
    return resolveInjectionOverhaul(this.config)
  },

  async _selectUnified(task: string, options: InjectOptions | undefined, engrams: Engram[], packs: LoadedPack[], budget: number, meaning: Map<string, number> | undefined, deadlineAt: number | undefined, intentTask?: string, storeRanking?: StoreRanking, pass?: ServePass | null): Promise<UnifiedResult> {
    return selectUnifiedInjection(this, task, options, engrams, packs, budget, meaning, deadlineAt, intentTask, storeRanking, pass)
  },

  _injectionStore(): StorageAdapter | null {
    if (this._remoteOnly) return null
    const adapter = this._primaryHybridAdapter()
    if (!adapter || typeof adapter.loadPinned !== 'function') return null
    if (typeof this._primaryStore.loadByIds !== 'function') return null
    return adapter
  },

  async _storeInjectionPool(store: StorageAdapter, query: string, options: InjectOptions | undefined, budget: number, semantic: boolean, deadlineAt: number | undefined): Promise<StoreInjectionPool | null> {
    return buildStoreInjectionPool(this, store, query, options, budget, semantic, deadlineAt)
  },
}
