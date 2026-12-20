import {
  resolveRecallDeadlineMs, resolveRerankerName, serveMarkFields, serveMarks, serveMarkText,
  type Plur,
} from '@plur-ai/core'
import { recordTelemetry } from '../telemetry.js'
import { defineTool, type RegisteredToolDefinition } from './define.js'
import { HINTS_INPUT } from './schemas.js'
import {
  _readContextScopes, _readSession, _recordInjectionTelemetry,
  _resolveInjectionSession, _resolveWriteSession, _stateOf,
} from './session-state.js'
import {
  attachRecallReport, attachRemoteStoreDegradation, extensionFields,
  formatInjectResponse, formatRecallItem, hintsOf, recordLookup,
} from './shared-helpers.js'

/** Most ids plur_get takes in one call. */
const GET_MAX_IDS = 50

const INJECT_HYBRID_DEPRECATION =
  'plur_inject_hybrid is deprecated since 0.24.1 — use plur_inject with mode: "hybrid". This alias will be removed in 0.26.'

interface RecallArgs {
  query: string
  hints?: Record<string, unknown>
  mode?: 'hybrid' | 'keyword'
  scope?: string
  domain?: string
  limit?: number
  budget?: { max_tokens?: number; max_results?: number }
  caller_session_id?: string
  include_replaced?: boolean
  include_episodes?: boolean
  session_id?: string
}

interface InjectArgs {
  task: string
  hints?: Record<string, unknown>
  mode?: 'keyword' | 'hybrid'
  budget?: number
  scope?: string
  session_id?: string
}

interface GetArgs {
  ids: unknown[]
  include_replaced?: boolean
  session_id?: string
}

interface SimilaritySearchArgs {
  query: string
  include_replaced?: boolean
  limit?: number
  scope?: string
  session_id?: string
}

async function runKeywordRecall(
  args: RecallArgs,
  plur: Plur,
  commonRecallOpts: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const kwMeta = await plur.recallWithMeta(args.query, {
    ...commonRecallOpts,
    limit: args.limit,
  })
  const results = kwMeta.engrams
  const response: Record<string, unknown> = {
    results: results.map(formatRecallItem),
    count: results.length,
    ...extensionFields(kwMeta),
    mode: 'keyword',
  }
  attachRemoteStoreDegradation(response, plur)
  attachRecallReport(response, kwMeta)
  return response
}

async function runHybridRecall(
  args: RecallArgs,
  plur: Plur,
  commonRecallOpts: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const budget = args.budget
  const cap = budget?.max_results ?? args.limit ?? 20
  const fetchLimit = budget?.max_results != null ? cap + 1 : cap
  const meta = await plur.recallHybridWithMeta(args.query, {
    ...commonRecallOpts,
    limit: fetchLimit,
  })
  recordTelemetry('recall')
  // Failed-recall telemetry is emitted once in core; ships only query hash, scope, domain and time, never raw text.
  const truncatedByCount = budget?.max_results != null && meta.engrams.length > cap
  let truncated = truncatedByCount
  let boundedResults = truncatedByCount ? meta.engrams.slice(0, cap) : meta.engrams
  if (budget?.max_tokens) {
    let tokenCount = 0
    const withinBudget = []
    for (const e of boundedResults) {
      const tokens = Math.ceil(e.statement.length / 4) + 20
      if (tokenCount + tokens > budget.max_tokens) { truncated = true; break }
      withinBudget.push(e)
      tokenCount += tokens
    }
    boundedResults = withinBudget
  }
  // A row from a team server carries no episode list: give it an empty one before it is read below.
  if (args.include_episodes === true) {
    for (const e of boundedResults) if (!Array.isArray(e.episode_ids)) e.episode_ids = []
  }
  const includeEpisodes = args.include_episodes === true
  const response: Record<string, unknown> = {
    results: boundedResults.map(e => {
      const base = formatRecallItem(e)
      if (includeEpisodes && e.episode_ids.length > 0) {
        const episodes = plur.timeline({ search: '' })
        base.episodes = episodes
          .filter(ep => e.episode_ids.includes(ep.id))
          .map(ep => ({ id: ep.id, summary: ep.summary, timestamp: ep.timestamp }))
      }
      return base
    }),
    count: boundedResults.length,
    ...extensionFields(meta),
    truncated,
    mode: meta.mode,
  }
  if (meta.mode === 'hybrid-degraded') {
    response.warning = meta.degraded_reason
      ? (meta.embedderError ?? meta.degraded_reason)
      : `Embedding layer unavailable — results are BM25-only. Run plur_doctor for diagnosis. Last error: ${meta.embedderError ?? 'unknown'}`
  }
  if (meta.degraded_reason) response.degraded_reason = meta.degraded_reason
  // Always report when a configured reranker did not engage instead of labelling RRF-only results reranked.
  if (resolveRerankerName() !== 'off') {
    response.reranked = meta.reranked ?? 0
    const rr = plur.rerankerStatus()
    if (boundedResults.length > 0 && (meta.reranked ?? 0) === 0 && rr.lastError) {
      const corruptNote = rr.lastErrorKind === 'corrupt-cache'
        ? ' The model cache looks corrupt (truncated download) — purge and re-download, see plur_doctor.'
        : ''
      response.reranker_warning = `PLUR_RERANKER is set but the reranker did not engage — results are RRF-only (fusion order, no cross-encoder rerank).${corruptNote} Last error: ${rr.lastError}. Run plur_doctor for diagnosis.`
    }
  }
  attachRemoteStoreDegradation(response, plur)
  attachRecallReport(response, meta)
  return response
}

async function recallHandlerInner(args: RecallArgs, plur: Plur): Promise<Record<string, unknown>> {
  const deadline_at = Date.now() + resolveRecallDeadlineMs()
  const mode = args.mode ?? 'hybrid'
  // An id-less recall with not exactly one session open always passes NO_SESSION, never the process slot.
  const readTarget = await _readSession(args, plur)
  const commonRecallOpts = {
    scope: args.scope,
    domain: args.domain,
    include_replaced: args.include_replaced === true,
    remote_timeout_ms: 2000,
    deadline_at,
    session_id: _resolveInjectionSession(args),
    trigger: 'tool' as const, // #1973: the agent called a tool
    ...hintsOf(args),
    session: readTarget.session,
    ...(readTarget.defaultScope !== undefined ? { defaultScope: readTarget.defaultScope } : {}),
    context_scopes: await _readContextScopes(args),
  }
  return mode === 'keyword'
    ? runKeywordRecall(args, plur, commonRecallOpts)
    : runHybridRecall(args, plur, commonRecallOpts)
}

/**
 * plur_recall, with what it returned recorded for the session manifest:
 * ids and a query hash, only when a session resolves. Recording is
 * best-effort and never changes or holds up the reply.
 */
async function recallHandler(args: RecallArgs, plur: Plur): Promise<Record<string, unknown>> {
  const result = await recallHandlerInner(args, plur)
  try {
    const res = result as { results?: Array<{ id?: unknown }>; injection_id?: string }
    const ids = (res.results ?? []).map(r => r.id).filter((id): id is string => typeof id === 'string')
    const record = {
      session_id: _resolveInjectionSession(args),
      ids,
      query: String(args.query ?? ''),
      source: (args.mode === 'keyword' ? 'recall' : 'recall_hybrid') as 'recall' | 'recall_hybrid',
      injection_id: res.injection_id,
    }
    setImmediate(() => {
      try { plur.recordRecall(record) } catch { /* recording what was returned must never fail the recall */ }
    })
  } catch { /* recording what was returned must never fail the recall */ }
  return result
}

/** Canonical `plur_inject` handler shared with the deprecated `plur_inject_hybrid` alias. */
async function injectHandler(args: InjectArgs, plur: Plur): Promise<Record<string, unknown>> {
  const state = _stateOf(args)
  const session_id = _resolveWriteSession(args, plur)
  const common = {
    budget: args.budget ?? plur.injectionBudget(),
    scope: args.scope,
    source: 'inject' as const,
    trigger: 'tool' as const, // #1973
    session_id,
    ...hintsOf(args),
  }
  if (args.mode === 'hybrid') {
    const deadline_at = Date.now() + resolveRecallDeadlineMs()
    const dial = await _readSession(args, plur)
    const result = await plur.injectHybrid(args.task, {
      ...common,
      deadline_at,
      dial_session: dial.session,
      ...(dial.defaultScope !== undefined ? { defaultScope: dial.defaultScope } : {}),
    })
    _recordInjectionTelemetry(session_id, result.injected_packs, state)
    const response = formatInjectResponse(result, {
      mode: result.mode === 'hybrid-degraded' ? 'hybrid-degraded' : 'hybrid',
      ...(result.degraded_reason ? { degraded_reason: result.degraded_reason } : {}),
      ...((result.mode === 'hybrid-degraded' || result.degraded_reason) && result.embedder_error ? { embedder_error: result.embedder_error } : {}),
    })
    attachRemoteStoreDegradation(response, plur)
    attachRecallReport(response, result)
    return response
  }
  const result = await plur.inject(args.task, common)
  _recordInjectionTelemetry(session_id, result.injected_packs, state)
  return formatInjectResponse(result)
}

const RECALL_TOOLS: RegisteredToolDefinition[] = [
  defineTool<RecallArgs>({
    name: 'plur_recall',
    folderGated: true,
    cursorCore: true,
    description: 'Use this to find memories relevant to a topic or question — not plur_similarity_search, which returns raw cosine scores for duplicate checks, and not plur_get, which fetches engrams by a known id. Search engrams by topic. Default mode is hybrid (BM25 + local embeddings via RRF) — set mode:"keyword" for BM25-only. Local search plus, when a configured enterprise store is part of the current project/work — or when the scope (or the default scope this session registered itself) is a personal user: scope and a remote store is configured with that same scope (exact match, case-insensitive; a call that names a personal scope contacts no other store, not even one set to dial: always) — one live timeout-bounded recall per remote host merged in (a `remote_stores` block + warning appears when a host is degraded; no host configured or implicated = fully local). Note: a project-scope filter also returns personal-family engrams (local, global, user:*, agent:*); an explicit scope=global recall returns ALL personal-family engrams — wider than scope=global INJECT, which is targeted to the global namespace only.',
    annotations: { title: 'Recall', readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query to find relevant engrams' },
        hints: HINTS_INPUT,
        mode: { type: 'string', enum: ['hybrid', 'keyword'], description: 'Search mode — hybrid (default): BM25 + embeddings via RRF; keyword: BM25-only (faster, embeddings-independent). budget, caller_session_id and include_episodes apply to hybrid mode only — in keyword mode use limit to bound results.' },
        scope: { type: 'string', description: 'Filter by scope (also includes global)' },
        domain: { type: 'string', description: 'Filter by domain prefix' },
        limit: { type: 'number', description: 'Max results to return (default 20)' },
        budget: { type: 'object', description: 'Budget constraints for sub-agents. Hybrid mode only — ignored when mode:"keyword".', properties: { max_tokens: { type: 'number' }, max_results: { type: 'number' } } },
        caller_session_id: { type: 'string', description: 'Session ID of calling agent for budget enforcement. Hybrid mode only — ignored when mode:"keyword".' },
        include_replaced: { type: 'boolean', description: 'Also return memories a correction replaced (marked) or that lost a confirmed contradiction. Default false: only the current one.' },
        include_episodes: { type: 'boolean', description: 'If true, include linked episode summaries for each engram (SP2 episodic anchoring). Hybrid mode only — ignored when mode:"keyword".' },
        session_id: { type: 'string', description: 'Session this recall belongs to (from plur_session_start). Its default scope (incl. mid-session plur_session_scope changes) sets the remote dialing context when no explicit scope filter is passed. Optional when one session is open; with none or several open and no session_id, no session default applies.' },
      },
      required: ['query'],
    },
    handler: recallHandler,
  }),

  defineTool<InjectArgs>({
    name: 'plur_inject',
    folderGated: true,
    cursorCore: false,
    description: 'Get a scored context injection for a task — returns directives and considerations within token budget. mode "keyword" (default): BM25 only, local store only; mode "hybrid": BM25 + embeddings, plus the live team-store leg when one is configured (falls back to BM25 if embeddings are unavailable).',
    annotations: { title: 'Inject', readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'The task description to inject context for' },
        hints: HINTS_INPUT,
        mode: { type: 'string', enum: ['keyword', 'hybrid'], description: 'Selection mode — keyword (default): BM25 only, local store only; hybrid: BM25 + embeddings and the team-store leg, with mode/degraded_reason/remote fields in the reply.' },
        budget: { type: 'number', description: 'Token budget for injection (default: injection_budget in config.yaml, 4000 when unset)' },
        scope: { type: 'string', description: 'Scope filter for engram selection' },
        session_id: { type: 'string', description: 'Session this injection belongs to (from plur_session_start). Optional when one session is open. With none or several open and no session_id, no session default applies and the injection is not attributed to any session.' },
      },
      required: ['task'],
    },
    handler: injectHandler,
  }),

  defineTool<InjectArgs>({
    name: 'plur_inject_hybrid',
    folderGated: true,
    cursorCore: false,
    description: '[Deprecated since 0.24.1 — use plur_inject with mode: "hybrid". Alias kept for one release.] Hybrid injection — BM25 + embeddings for better context selection. Falls back to BM25 if embeddings unavailable.',
    annotations: { title: 'Inject (hybrid) [deprecated alias]', readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'The task description to inject context for' },
        hints: HINTS_INPUT,
        budget: { type: 'number', description: 'Token budget for injection (default: injection_budget in config.yaml, 4000 when unset)' },
        scope: { type: 'string', description: 'Scope filter for engram selection' },
        session_id: { type: 'string', description: 'Session this injection belongs to (from plur_session_start). Optional when one session is open. With none or several open and no session_id, no session default applies and the injection is not attributed to any session.' },
      },
      required: ['task'],
    },
    handler: async (args, plur) => {
      console.error('[plur:warning]', INJECT_HYBRID_DEPRECATION)
      return await injectHandler({ ...args, mode: 'hybrid' }, plur)
    },
  }),

  defineTool<GetArgs>({
    name: 'plur_get',
    folderGated: true,
    cursorCore: false,
    description:
      'Fetch engrams by id. Use this when you already hold an id (from a receipt, a tension, a feedback prompt, a log or an earlier reply) and want the whole engram; use plur_recall when you have a topic and no id. ' +
      'Read-only. Returns every field: statement, scope, status, provenance, relations and activation. ' +
      'An id that matches nothing, or names a forgotten engram, comes back in `not_found`; that is a normal answer, not an error. ' +
      'An id whose engram was replaced by a correction comes back in `replaced` with the id to read instead; include_replaced: true returns its text too. ' +
      `Up to ${GET_MAX_IDS} ids per call. ` +
      "Team (remote) store ids: found when that store's rows are in this machine's cached copy of the store (the same rows plur_recall searches locally); no live per-id request is sent to the team server, so an id the cache does not hold is reported in `not_found`.",
    annotations: { title: 'Get engrams by id', readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: GET_MAX_IDS,
          description: 'Engram ids exactly as PLUR returned them, e.g. ["ENG-2026-08-21-086"]. A team row keeps its store prefix.',
        },
        include_replaced: { type: 'boolean', description: 'Also return engrams that a correction replaced.' },
      },
      required: ['ids'],
    },
    handler: async (args, plur) => {
      const asked = (args.ids ?? [])
        .filter((x): x is string => typeof x === 'string')
        .map(x => x.trim())
        .filter(x => x.length > 0)
      const ids = [...new Set(asked)]
      if (ids.length === 0) {
        return { error: 'plur_get: pass at least one engram id in `ids`.', success: false, _isError: true }
      }
      if (ids.length > GET_MAX_IDS) {
        return { error: `plur_get: at most ${GET_MAX_IDS} ids per call (got ${ids.length}).`, success: false, _isError: true }
      }
      const readTarget = await _readSession(args, plur)
      const readOpts = {
        session: readTarget.session,
        ...(readTarget.defaultScope !== undefined ? { defaultScope: readTarget.defaultScope } : {}),
      }
      const rows = await plur.withoutWithheld(await plur.getByIds(ids, { include_replaced: args.include_replaced === true, ...readOpts }))
      const byId = new Map(rows.map(e => [e.id, e] as const))
      const unseen = ids.filter(id => !byId.has(id))
      const replaced = (unseen.length > 0 ? await plur.withoutWithheld(await plur.getByIds(unseen, { include_replaced: true, ...readOpts })) : [])
        .map(e => ({ id: e.id, replaced_by: serveMarks(e).replaced_by ?? [] }))
      const engrams: Record<string, unknown>[] = []
      const not_found: string[] = []
      for (const id of ids) {
        const e = byId.get(id)
        if (!e) { if (!replaced.some(r => r.id === id)) not_found.push(id); continue }
        const raw = e as unknown as Record<string, unknown>
        const out: Record<string, unknown> = Object.fromEntries(Object.entries(raw).filter(([k]) => !k.startsWith('_')))
        const fromPack = typeof raw._pack === 'string' ? raw._pack : (typeof raw.pack === 'string' && raw.pack.length > 0 ? raw.pack : undefined)
        if (fromPack) out.from_pack = fromPack
        if (raw._fromRemoteStore === true) out.from_remote_store = true
        if (raw._serverMarks) out.server_marks = raw._serverMarks
        Object.assign(out, serveMarkFields(e))
        engrams.push(out)
      }
      recordLookup(plur, args, [...byId.keys()], ids.join(' '))
      return {
        engrams,
        count: engrams.length,
        not_found,
        ...(replaced.length > 0 ? { replaced } : {}),
        ...(not_found.length > 0
          ? { message: `${not_found.length} of ${ids.length} id(s) not found: ${not_found.join(', ')}.` }
          : {}),
      }
    },
  }),

  defineTool<SimilaritySearchArgs>({
    name: 'plur_similarity_search',
    folderGated: true,
    cursorCore: false,
    description: 'Use this to check whether a statement duplicates or overlaps what is already stored: embedding-only, local, with a raw cosine score per hit — not plur_recall, which is the search to use when you want relevant memories on a topic. Search engrams by cosine similarity, returning scores. Used for dedup classification — scores > 0.9 indicate duplicates, 0.7-0.9 related, < 0.7 new.',
    annotations: { title: 'Similarity search', readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query to find similar engrams' },
        include_replaced: { type: 'boolean', description: 'Also return engrams a correction replaced, marked.' },
        limit: { type: 'number', description: 'Max results to return (default 20)' },
        scope: { type: 'string', description: 'Filter by scope (also includes global)' },
      },
      required: ['query'],
    },
    handler: async (args, plur) => {
      const readTarget = await _readSession(args, plur)
      const results = await plur.similaritySearch(args.query, {
        limit: args.limit,
        scope: args.scope,
        include_replaced: args.include_replaced === true,
        session: readTarget.session,
        ...(readTarget.defaultScope !== undefined ? { defaultScope: readTarget.defaultScope } : {}),
      })
      recordLookup(plur, args, results.map(r => r.engram.id), String(args.query ?? ''))
      return {
        results: results.map(r => ({
          engram_id: r.engram.id,
          statement: r.engram.statement + serveMarkText(r.engram),
          ...serveMarkFields(r.engram),
          scope: r.engram.scope,
          cosine_score: Math.round(r.score * 1000) / 1000,
          type: r.engram.type,
          polarity: r.engram.polarity,
          tags: r.engram.tags,
        })),
        count: results.length,
      }
    },
  }),
]

export function recallTools(): RegisteredToolDefinition[] {
  return RECALL_TOOLS
}
