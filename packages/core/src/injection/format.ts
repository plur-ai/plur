/**
 * Injection formatting, extension finalization, co-injection provenance
 * recording, and counter bookkeeping extracted from `plur/injection.ts`.
 */
import * as fs from 'fs'
import { join } from 'path'
import type { LoadedPack } from '../engrams.js'
import { AFTER_SERVE_RESERVE_TOKENS, CONTEXT_BUDGET_SHARE, renderContext, textTokens } from '../extensions/context-block.js'
import type { ServedItem } from '../extensions/types.js'
import { withLock } from '../file-lock.js'
import { computeQueryHash, generateInjectionId, isRecentDuplicateInjection } from '../history.js'
import type { Plur } from '../index.js'
import { DEGRADED_MESSAGES } from '../plur/runtime-state.js'
import {
  EXTENSION_LABEL,
  DEFAULT_GRACE_DAYS,
  assignLayer,
  automaticGate,
  estimateTokens,
  formatWithLayer,
  isInjectVisible,
  pinAlwaysLoads,
  pinnedShareRatio,
  selectAndSpread,
  splitWireSections,
  stripAssociations,
  stripScoring,
  type InternalInjectionResult,
  type ScoredEngram,
  type WireEngram,
} from '../inject.js'
import { packNameOf } from '../internal-meta.js'
import { logger } from '../logger.js'
import { BOOKKEEPING_RESERVE_MS } from '../plur/helpers.js'
import type { ServePass } from '../plur/serve-pass.js'
import { settleBy, withoutShadowingRows } from '../remote-recall.js'
import { DEFAULT_INJECTION_BUDGET } from '../schemas/config.js'
import type { Engram } from '../schemas/engram.js'
import { NO_SESSION } from '../session-scopes.js'
import { makeStoreDir } from '../store-access.js'
import type { InjectionResult, InjectOptions } from '../types.js'
import { rrfOrder, type StoreRanking } from './pool.js'

interface ReservedBudget {
  budget: number
  contextTokens: number
  included: Engram[]
}

async function reserveExtensionBudget(
  pass: ServePass | null | undefined,
  wholeBudget: number,
  options: InjectOptions | undefined,
): Promise<ReservedBudget> {
  if (!pass) return { budget: wholeBudget, contextTokens: 0, included: [] }
  const share = Math.max(0, Math.floor(wholeBudget * CONTEXT_BUDGET_SHARE))
  const text = renderContext(pass.plan.context, share).tokens
  const contextTokens = pass.has.after ? Math.min(share, text + AFTER_SERVE_RESERVE_TOKENS) : text
  let spent = 0
  const included: Engram[] = []
  for (const e of await pass.included(options, new Set())) {
    const cost = estimateTokens(e as ScoredEngram)
    if (spent + cost > share) continue
    spent += cost
    included.push(e)
  }
  return { budget: wholeBudget - contextTokens - spent, contextTokens, included }
}

async function resolveFallbackMeaning(
  plur: Plur,
  task: string,
  options: InjectOptions | undefined,
  deadlineAt: number | undefined,
): Promise<{ embeddingBoosts: Map<string, number> | undefined; degraded?: StoreRanking['degraded'] }> {
  const leg = plur._corpusMeaningBoosts(task, options, plur._injectionMode(options) === 'unified', undefined, deadlineAt)
  const settled: { done: boolean; value?: Map<string, number>; error?: unknown } = deadlineAt === undefined
    ? await leg.then(value => ({ done: true as const, value }), (error: unknown) => ({ done: true as const, error }))
    : await settleBy(leg, deadlineAt)
  if (!settled.done) {
    return {
      embeddingBoosts: undefined,
      degraded: { embedder_error: DEGRADED_MESSAGES.semantic_deadline, degraded_reason: 'semantic_deadline' },
    }
  }
  if (settled.error !== undefined) {
    return {
      embeddingBoosts: undefined,
      degraded: { embedder_error: (settled.error as Error)?.message ?? String(settled.error) },
    }
  }
  return { embeddingBoosts: settled.value ?? new Map() }
}

async function mergeRemoteCandidates(
  plur: Plur,
  allEngrams: Engram[],
  embeddingBoosts: Map<string, number> | undefined,
  storeOrder: string[] | undefined,
  remote: { engrams: Engram[]; boosts: Map<string, number> } | undefined,
): Promise<{ allEngrams: Engram[]; embeddingBoosts: Map<string, number> | undefined; storeOrder: string[] | undefined }> {
  if (!remote || remote.engrams.length === 0) return { allEngrams, embeddingBoosts, storeOrder }
  const rows = withoutShadowingRows(await plur._withoutPrimaryShadows(remote.engrams), allEngrams)
  if (rows.length === 0) return { allEngrams, embeddingBoosts, storeOrder }
  const kept = new Set(rows.map(e => e.id))
  const serverBoosts = new Map([...remote.boosts].filter(([id]) => kept.has(id)))

  const serverIds = new Set(rows.map(e => e.id))
  const mergedEngrams = [...allEngrams.filter(e => !serverIds.has(e.id)), ...rows]

  let mergedBoosts = embeddingBoosts
  if (mergedBoosts) {
    for (const [id, boost] of serverBoosts) {
      const cur = mergedBoosts.get(id)
      mergedBoosts.set(id, cur === undefined ? boost : Math.max(cur, boost))
    }
  } else {
    mergedBoosts = serverBoosts
  }

  let mergedOrder = storeOrder
  if (mergedOrder) {
    const serverOrder = [...rows].sort((a, b) => (serverBoosts.get(b.id) ?? 0) - (serverBoosts.get(a.id) ?? 0)).map(e => e.id)
    mergedOrder = rrfOrder([mergedOrder, serverOrder])
  }
  return { allEngrams: mergedEngrams, embeddingBoosts: mergedBoosts, storeOrder: mergedOrder }
}

function filterPermittedCorpus(
  allEngrams: Engram[],
  allPacks: LoadedPack[],
  permitted: readonly string[] | undefined,
): { engrams: Engram[]; packs: LoadedPack[] } {
  const inScope = (e: Engram): boolean => permitted === undefined || permitted.includes(e.scope)
  // A pack memory is scored once by the pack rules, never a second time under personal rules.
  const withoutPacks = allEngrams.filter(e => packNameOf(e) === undefined)
  const engrams = permitted === undefined ? withoutPacks : withoutPacks.filter(inScope)
  const packs = permitted === undefined
    ? allPacks
    : allPacks.map(p => ({ ...p, engrams: p.engrams.filter(inScope) })).filter(p => p.engrams.length > 0)
  return { engrams, packs }
}

async function runLegacyWithPass(
  plur: Plur,
  task: string,
  options: InjectOptions | undefined,
  engrams: Engram[],
  packs: LoadedPack[],
  budget: number,
  embeddingBoosts: Map<string, number> | undefined,
  intentTask: string | undefined,
  includePinned: boolean,
  pass: ServePass | null | undefined,
): Promise<InternalInjectionResult> {
  const admit = pass ? { admit: (e: Engram): boolean => pass.matches(e) && (e.pinned === true || pass.closeEnough(e.id, embeddingBoosts)) } : {}
  const legacySelection = (more: { onScored?: (s: ReadonlyArray<{ id: string; score: number }>) => void; rescored?: ReadonlyMap<string, number> } = {}): InternalInjectionResult => selectAndSpread(
    {
      prompt: task,
      ...(intentTask !== undefined ? { intentPrompt: intentTask } : {}),
      scope: options?.scope,
      // Mounted-scope visibility grants never widen `options.scopes`.
      grantedScopes: plur._grantedScopes(),
      maxTokens: budget,
    },
    engrams,
    packs,
    {
      spread_cap: plur.config.injection?.spread_cap,
      spread_budget: plur.config.injection?.spread_budget,
      expiry: plur.config.expiry,
      pinned_hard_ratio: plur.config.injection?.pinned_hard_ratio,
      pinned_ratio: plur.config.injection?.pinned_ratio,
      include_pinned: includePinned,
      load: plur._loadContext(engrams, options),
      now: plur._now(),
      ...admit,
      ...more,
    },
    embeddingBoosts,
  )
  if (!pass) return legacySelection()
  let scored: ReadonlyArray<{ id: string; score: number }> = []
  let result = legacySelection({ onScored: s => { scored = s } })
  if (pass.has.rank && scored.length > 0) {
    scored = await pass.rank(scored)
    result = legacySelection({ rescored: new Map(scored.map(s => [s.id, s.score])) })
  }
  for (const s of scored) pass.scores.set(s.id, s.score)
  return result
}

function countInjectedPacks(result: InternalInjectionResult): Record<string, number> | undefined {
  const allRows = [...result.directives, ...result.constraints, ...result.consider]
  if (allRows.length === 0) return undefined
  const counts: Record<string, number> = {}
  for (const e of allRows) {
    const key = (e as { _pack?: string })._pack ?? e.pack ?? '__personal__'
    counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
}

async function recordCoInjectionAndCounters(
  plur: Plur,
  task: string,
  injectionId: string,
  injectedIds: string[],
  tokensUsed: number,
  options: InjectOptions | undefined,
  deadlineAt: number | undefined,
): Promise<void> {
  if (injectedIds.length === 0 || options?.signal?.aborted === true) return
  const queryHash = computeQueryHash(task)
  const historyDir = join(plur.paths.root, 'history')
  let recordedInjection = false
  const dedupApplies = options?.source === 'hook'
  // NO_SESSION selects "no session default" for the dial context; never recorded as a session id.
  const recordedSessionId = options?.session_id === NO_SESSION ? undefined : options?.session_id
  const bk = options?.bookkeeping_deadline_at
  const counterDeadline = typeof bk === 'number' && Number.isFinite(bk)
    ? Math.min(bk, deadlineAt ?? Number.POSITIVE_INFINITY)
    : deadlineAt
  const counterLeft = counterDeadline !== undefined && Number.isFinite(counterDeadline) ? counterDeadline - Date.now() : Number.POSITIVE_INFINITY
  const counterSkipped = !plur._remoteOnly && (!(counterLeft > 0) || counterLeft < BOOKKEEPING_RESERVE_MS)

  const writeCoInjection = (): void => {
    if (dedupApplies && isRecentDuplicateInjection(plur.paths.root, queryHash, injectedIds, 5_000, options?.source, recordedSessionId, plur._now().getTime())) return
    try {
      const wrote = plur._appendHistory({
        event: 'co_injection',
        engram_id: injectionId,
        timestamp: plur._now().toISOString(),
        data: {
          ids: injectedIds,
          query_hash: queryHash,
          tokens_used: tokensUsed,
          source: options?.source ?? 'inject',
          ...(options?.scope ? { scope: options.scope } : {}),
          ...(recordedSessionId ? { session_id: recordedSessionId } : {}),
          ...(counterSkipped ? { counter_skipped: true } : {}),
        },
      })
      for (const id of injectedIds) plur._lastInjectionByEngram.set(id, injectionId)
      recordedInjection = wrote
    } catch { /* best-effort */ }
  }

  try {
    if (!fs.existsSync(historyDir)) makeStoreDir(historyDir)
    withLock(join(historyDir, 'co-injection-dedup'), writeCoInjection, { maxRetries: 12, baseDelay: 2 })
  } catch {
    writeCoInjection()
  }

  if (!recordedInjection || plur._remoteOnly) return
  await incrementInjectionCounts(plur, injectedIds, counterDeadline)
}

async function incrementInjectionCounts(
  plur: Plur,
  injectedIds: string[],
  counterDeadline: number | undefined,
): Promise<void> {
  try {
    await plur._bookkeepingWithinDeadline(counterDeadline, async (tooLate) => {
      const primaryEngrams = await plur._loadTargeted(injectedIds)
      const injectedSet = new Set(injectedIds)
      const touched: Engram[] = []
      for (const e of primaryEngrams) {
        if (injectedSet.has(e.id)) {
          e.injection_count = (e.injection_count ?? 0) + 1
          touched.push(e)
        }
      }
      if (tooLate()) return
      await plur._updateEngrams(primaryEngrams, touched)
    }, BOOKKEEPING_RESERVE_MS)
  } catch (err) {
    const name = (err as Error)?.constructor?.name
    if (name === 'EngramStoreShrinkError' || name === 'EngramStoreUnreadableError') {
      logger.warning(
        `[plur] injection counters were not recorded: ${(err as Error).message}. `
        + `The injection itself succeeded — this is a store-integrity signal, not an injection failure.`,
      )
    }
  }
}

/** Finalize extension pass: merge included rows, apply limit/filter/afterServe hooks, and attach labels. */
export async function finishExtensionInjection(
  plur: Plur,
  pass: ServePass,
  result: InternalInjectionResult,
  included: Engram[],
  options: InjectOptions | undefined,
  budget: number,
  contextTokens: number,
  meaning: ReadonlyMap<string, number> | undefined,
): Promise<{ result: InternalInjectionResult; context: string[] }> {
  const chosen = new Set([...result.directives, ...result.constraints, ...result.consider].map(e => e.id))
  const asked = new Set((pass.plan.include ?? []).map(i => i.id))
  const extra = splitWireSections(included.filter(e => !chosen.has(e.id)).map(e => stripScoring(stripAssociations(e as ScoredEngram))))
  const sections = {
    directives: [...result.directives, ...extra.directives],
    constraints: [...result.constraints, ...extra.constraints],
    consider: [...result.consider, ...extra.demoted],
  }
  const rows: WireEngram[] = [...sections.directives, ...sections.constraints, ...sections.consider]
  const scores = [...pass.scores.values()]
  const best = scores.length ? Math.max(...scores) : 1
  const low = scores.length ? Math.min(...scores) : 0
  let items: ServedItem[] = rows.map(e => {
    const closeness = meaning?.get(e.id)
    return {
      id: e.id,
      statement: e.statement,
      kind: e.type,
      store: plur._storeName(e),
      score: pass.scores.get(e.id) ?? (e.pinned ? best : low),
      ...(closeness !== undefined ? { closeness } : {}),
    }
  })
  if (pass.plan.limit !== undefined && items.length > pass.plan.limit) {
    const pinned = new Set(rows.filter(e => e.pinned).map(e => e.id))
    const weight = (i: ServedItem): number => pinned.has(i.id) ? 2 : asked.has(i.id) ? 1 : 0
    const first = new Set([...items].sort((a, b) => weight(b) - weight(a) || b.score - a.score).slice(0, pass.plan.limit).map(i => i.id))
    items = items.filter(i => first.has(i.id))
  }
  const kept = await pass.keep(items)
  const mayLoad = automaticGate(plur._now().getTime(), plur.config.expiry?.mode ?? 'hard', plur.config.expiry?.grace_days ?? DEFAULT_GRACE_DAYS, plur._loadContext([], options))
  const served = new Set(rows
    .filter(e => kept.has(e.id) && mayLoad(e as unknown as Engram)
      && (options?.scopes === undefined || options.scopes.includes(e.scope))
      && isInjectVisible(e.scope, options?.scope, plur._grantedScopes()))
    .map(e => e.id))
  pass.noteIncluded(new Set([...asked].filter(id => served.has(id))))
  const after = await pass.afterServe(items.filter(i => served.has(i.id)), meaning)
  const context = renderContext([...pass.plan.context, ...after], Math.min(contextTokens, budget))
  pass.noteContextDropped(context.dropped)

  let labelTokens = 0
  const labelled = (e: WireEngram): WireEngram => {
    const l = pass.labels[e.id]
    const text = l ? `${l.extension}: ${l.label}` : ''
    const cost = text ? textTokens(EXTENSION_LABEL(text)) : 0
    if (!text || context.tokens + labelTokens + cost > Math.min(contextTokens, budget)) return e
    labelTokens += cost
    return { ...e, _extensionLabel: text } as WireEngram
  }
  const only = (list: WireEngram[]): WireEngram[] => list.filter(e => served.has(e.id))
  const cost = (list: WireEngram[]): number => list.reduce((n, e) => n + estimateTokens(e as unknown as ScoredEngram), 0)
  const added = [...extra.directives, ...extra.constraints, ...extra.demoted]
  const gone = [...result.directives, ...result.constraints, ...result.consider].filter(e => !served.has(e.id))
  const shown = {
    constraints: only(sections.constraints).map(labelled),
    directives: only(sections.directives).map(labelled),
    consider: only(sections.consider).map(labelled),
  }
  return {
    context: context.texts,
    result: {
      ...result,
      directives: shown.directives,
      constraints: shown.constraints,
      consider: shown.consider,
      tokens_used: {
        directives: Math.max(0, result.tokens_used.directives + cost(only(added)) - cost(gone)) + context.tokens + labelTokens,
        consider: result.tokens_used.consider,
      },
    },
  }
}

/**
 * Run candidate assembly, selection, rendering, provenance logging, and result formatting.
 * Co-injection history carries ids and query hash only, never statements, and a history write failure never breaks injection.
 */
export async function formatInjection(
  plur: Plur,
  task: string,
  options?: InjectOptions,
  embeddingBoosts?: Map<string, number>,
  remote?: { engrams: Engram[]; boosts: Map<string, number> },
  deadlineAt?: number,
  intentTask?: string,
  pass?: ServePass | null,
): Promise<InjectionResult> {
  const wholeBudget = options?.budget ?? plur.config.injection_budget ?? DEFAULT_INJECTION_BUDGET
  const { budget, contextTokens, included } = await reserveExtensionBudget(pass, wholeBudget, options)

  const injectionStore = plur._injectionStore()
  const storePool = injectionStore
    ? await plur._storeInjectionPool(injectionStore, task, options, budget, embeddingBoosts !== undefined && !plur.embedderStatus().disabled, deadlineAt)
    : null
  // remote-only: team store rows + packs, never the personal store.
  let allEngrams = storePool ? storePool.engrams : await plur._readCorpus()
  let fallbackDegraded: StoreRanking['degraded']
  if (injectionStore && !storePool && embeddingBoosts !== undefined && embeddingBoosts.size === 0 && !plur.embedderStatus().disabled) {
    const fallback = await resolveFallbackMeaning(plur, task, options, deadlineAt)
    embeddingBoosts = fallback.embeddingBoosts
    fallbackDegraded = fallback.degraded
  }
  const allPacks = plur._remoteOnly?.blocked ? [] : plur._loadInstalledPacks()
  if (storePool?.meaning) {
    const merged = new Map(embeddingBoosts ?? [])
    for (const [id, v] of storePool.meaning) merged.set(id, Math.max(v, merged.get(id) ?? 0))
    embeddingBoosts = merged
  }
  const merged = await mergeRemoteCandidates(plur, allEngrams, embeddingBoosts, storePool?.order, remote)
  allEngrams = merged.allEngrams
  embeddingBoosts = merged.embeddingBoosts
  const storeOrder = merged.storeOrder

  const { engrams, packs } = filterPermittedCorpus(allEngrams, allPacks, options?.scopes)
  const selection = plur._injectionMode(options)
  const includePinned = options?.include_pinned !== false
  const unifiedResult = selection === 'unified'
    ? await plur._selectUnified(task, options, engrams, packs, budget, embeddingBoosts, deadlineAt, intentTask,
      storePool ? { ...storePool, order: storeOrder! } : undefined, pass)
    : null
  let result: InternalInjectionResult = unifiedResult
    ?? await runLegacyWithPass(plur, task, options, engrams, packs, budget, embeddingBoosts, intentTask, includePinned, pass)

  let extensionContext: string[] = []
  if (pass) ({ result, context: extensionContext } = await plur._finishInjection(pass, result, included, options, wholeBudget, contextTokens, embeddingBoosts))

  if (result.spread_drops) {
    plur._spreadDrops.dropped_unresolvable += result.spread_drops.dropped_unresolvable
    plur._spreadDrops.dropped_retired += result.spread_drops.dropped_retired
  }

  const load = plur._loadContext([], options)
  const renderAt = { nowMs: plur._now().getTime() }
  const directivesStr = formatWithLayer(result.directives, assignLayer('directives'), renderAt)
  const constraintsStr = formatWithLayer(result.constraints, assignLayer('constraints'), renderAt)
  const considerStr = [formatWithLayer(result.consider, assignLayer('consider'), renderAt), ...extensionContext].filter(Boolean).join('\n\n')
  const count = result.directives.length + result.constraints.length + result.consider.length
  const tokensUsed = result.tokens_used.directives + result.tokens_used.consider
  const injected_ids = [...result.directives, ...result.constraints, ...result.consider].map(e => e.id)
  const injected_packs = countInjectedPacks(result)
  const injection_id = pass?.injectionId ?? generateInjectionId()

  await recordCoInjectionAndCounters(plur, task, injection_id, injected_ids, tokensUsed, options, deadlineAt)

  const warnings = await plur._tensionWarningsFor(injected_ids, pass?.has.filter === true)
  const extensions = pass?.done()
  const rankingDegraded = unifiedResult?.ranking_degraded ?? storePool?.degraded ?? fallbackDegraded
  const taskIds = unifiedResult?.task_ids

  return {
    directives: directivesStr,
    constraints: constraintsStr,
    consider: considerStr,
    count,
    tokens_used: tokensUsed,
    injected_ids,
    injection_id,
    ...(extensions ? { extensions } : {}),
    ...(injected_packs ? { injected_packs } : {}),
    always_on_ids: [...result.directives, ...result.constraints, ...result.consider]
      .filter(e => e.pinned === true && pinAlwaysLoads(e.scope, options?.scope, load.ownScopes)).map(e => e.id),
    ...(result.omitted_pinned?.length ? { omitted_pinned: result.omitted_pinned } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    selection,
    pins_included: includePinned,
    ...(includePinned ? { pinned_share_tokens: Math.floor(wholeBudget * pinnedShareRatio(plur.config.injection?.pinned_ratio)) } : {}),
    ...(unifiedResult?.relevance ? { relevance: unifiedResult.relevance } : {}),
    ...(taskIds ? { task_ids: pass ? taskIds.filter(id => injected_ids.includes(id)) : taskIds } : {}),
    ...(rankingDegraded ? {
      mode: 'hybrid-degraded' as const,
      embedder_error: rankingDegraded.embedder_error,
      ...(rankingDegraded.degraded_reason ? { degraded_reason: rankingDegraded.degraded_reason } : {}),
    } : {}),
  }
}
