import * as fs from 'node:fs'
import { join } from 'node:path'
import { atomicWrite } from './atomic-write.js'
import { computeContentHash } from './content-hash.js'
import { ExtensionRefusedError } from './extensions/report.js'
import { generateEngramId, parseNamespacedId } from './engrams.js'
import { isLockedMemoryError, type OwnerConfirmedOption } from './locked.js'
import { logger } from './logger.js'
import { readChangeJournal, type ChangeRecord, type PendingChange } from './change-journal.js'
import { resolveConsolidateConfig, type PlurConfig } from './schemas/config.js'
import type { Engram } from './schemas/engram.js'
import type { LlmFunction } from './types.js'
import type { HistoryEvent } from './history-core.js'
import type { WriteAdmission, WriteRequest } from './write-gate.js'
import {
  CONSOLIDATE_CHANGE_KIND,
  CONSOLIDATE_QUEUE_FILE,
  CONSOLIDATE_QUEUE_MAX_BYTES,
  CONSOLIDATE_STATE_FILE,
  CONSOLIDATION_PLAN_KIND,
  approvalCovers,
  assertConsolidationPlan,
  blockKeyFor,
  buildConsolidationPrompt,
  candidatePairs,
  clusterProtectedReasons,
  completeLinkageClusters,
  ConsolidateApplyDisabledError,
  ConsolidateTrialRequiredError,
  mergeEngrams,
  mixedPolarity,
  newPlanId,
  nightlySeed,
  parseConsolidationResponse,
  polarityOf,
  referencesTo,
  refreshProgress,
  remapReferences,
  retireInto,
  seededSample,
  structuredBodyOf,
  type ConsolidateApplyOptions,
  type ConsolidateApplyResult,
  type ConsolidatePlanOptions,
  type ConsolidateSkipReason,
  type ConsolidationItem,
  type ConsolidationPlan,
  type PlanCluster,
} from './consolidate.js'

/** Internal store-wiring contract consumed by the consolidation runner. */
export interface ConsolidateHost {
  readonly root: string
  readonly config: PlurConfig
  readonly readonly: boolean
  readonly embeddingsDisabled: boolean
  reloadConfigIfChanged(): void
  now(): Date
  remoteOnlyRefuseLocalStore(what: string): void
  isRemoteBackedScope(scope: string): boolean
  assertChangeJournalSupported(): void
  loadPrimary(): Promise<Engram[]>
  loadAll(): Promise<Engram[]>
  engramVectors(eligible: Engram[], opts?: { embedMissing?: boolean; disabled?: boolean }): Promise<{ vectors: Map<string, Float32Array>; missing: string[] }>
  idsInUse(): Promise<string[]>
  rememberMintedId(id: string): void
  appendHistory(event: HistoryEvent): void
  dropQuotes(ids: readonly string[]): string[]
  consolidationExclusion(engram: Engram): string | null
  admitWrite(request: WriteRequest): WriteAdmission
  beginChange(kind: string, meta?: Record<string, unknown>, options?: OwnerConfirmedOption): PendingChange
}

export type ConsolidateTarget = ConsolidateHost | { _consolidateHost(): ConsolidateHost }

function toHost(target: ConsolidateTarget): ConsolidateHost {
  return '_consolidateHost' in target ? target._consolidateHost() : target
}

function readQueueTail(path: string): string | null {
  let fd: number
  try { fd = fs.openSync(path, 'r') } catch { return null }
  try {
    const size = fs.fstatSync(fd).size
    const start = Math.max(0, size - CONSOLIDATE_QUEUE_MAX_BYTES)
    const buf = Buffer.alloc(size - start)
    let off = 0
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, start + off)
      if (n <= 0) break
      off += n
    }
    const text = buf.subarray(0, off).toString('utf8')
    if (start === 0) return text
    const nl = text.indexOf('\n')
    return nl < 0 ? '' : text.slice(nl + 1)
  } finally { fs.closeSync(fd) }
}

export function readConsolidateState(root: string): { last_nightly_at?: string; carry_ids?: string[] } {
  try {
    return JSON.parse(fs.readFileSync(join(root, CONSOLIDATE_STATE_FILE), 'utf8')) ?? {}
  } catch { return {} }
}

export function readConsolidateQueue(root: string): string[] {
  const text = readQueueTail(join(root, CONSOLIDATE_QUEUE_FILE))
  if (text === null) return []
  const ids: string[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const q = JSON.parse(line) as { id?: string; neighbour_id?: string }
      if (q.id) ids.push(q.id)
      if (q.neighbour_id) ids.push(q.neighbour_id)
    } catch { /* skip malformed line */ }
  }
  return [...new Set(ids)]
}

export function finishNightlyPlan(host: ConsolidateHost, plan: ConsolidationPlan): void {
  if (plan.mode !== 'nightly' || !plan.nightly || !plan.progress.complete || host.readonly) return
  try {
    atomicWrite(join(host.root, CONSOLIDATE_STATE_FILE), JSON.stringify({
      last_nightly_at: plan.created_at,
      last_seed: plan.seed,
      last_plan_id: plan.plan_id,
      carry_ids: plan.nightly.carried_ids ?? [],
    }, null, 2) + '\n', { mode: 0o600 })
  } catch (err) {
    logger.warning(`[plur] consolidate: the nightly state could not be saved (${(err as Error).message}); the next nightly run will look further back`)
    return
  }
  const consumed = new Set(plan.nightly.queued_ids)
  if (consumed.size === 0) return
  const path = join(host.root, CONSOLIDATE_QUEUE_FILE)
  try {
    const text = readQueueTail(path)
    if (text === null) return
    const kept = text.split('\n').filter(line => {
      if (!line.trim()) return false
      try { return !consumed.has((JSON.parse(line) as { id?: string }).id ?? '') } catch { return false }
    })
    atomicWrite(path, kept.length > 0 ? kept.join('\n') + '\n' : '', { mode: 0o600 })
  } catch (err) {
    logger.warning(`[plur] consolidate: consumed paraphrase-queue entries could not be removed (${(err as Error).message}); they are looked at again next time`)
  }
}

function buildPlanClusters(
  found: Array<{ members: string[]; min_similarity: number }>,
  byId: Map<string, Engram>,
): { clusters: PlanCluster[]; mixed: number; protectedCount: number } {
  let mixed = 0
  let protectedCount = 0
  const clusters: PlanCluster[] = []
  for (const c of found.sort((x, y) => y.min_similarity - x.min_similarity)) {
    const members = c.members.map(id => byId.get(id)!).sort((x, y) => (x.id < y.id ? -1 : 1))
    if (mixedPolarity(members)) { mixed++; continue }
    const reasons = clusterProtectedReasons(members)
    if (reasons.length > 0) protectedCount++
    clusters.push({
      id: `K-${String(clusters.length + 1).padStart(4, '0')}`,
      scope: members[0].scope,
      block: blockKeyFor(members[0]),
      members: members.map(e => ({
        id: e.id,
        statement: e.statement,
        statement_hash: computeContentHash(e.statement),
        pinned: (e as { pinned?: boolean }).pinned === true,
        locked: e.commitment === 'locked',
        polarity: polarityOf(e),
        retrieval_strength: e.activation?.retrieval_strength ?? 0,
      })),
      min_similarity: Number(c.min_similarity.toFixed(4)),
      polarity: polarityOf(members[0]),
      protected_reasons: reasons,
      requires_owner_approval: reasons.length > 0,
      approved: false,
      decision: 'pending',
    })
  }
  return { clusters, mixed, protectedCount }
}

function buildNightlyFocus(
  host: ConsolidateHost,
  eligible: Engram[],
  seed: string,
  now: Date,
  sampleSize: number,
  maxChanges: number,
): { focus: Set<string>; nightly: NonNullable<ConsolidationPlan['nightly']> } {
  const state = readConsolidateState(host.root)
  const since = state.last_nightly_at ?? null
  const changed = since ? eligible.filter(e => (e.updated_at ?? e.created_at ?? '') > since).map(e => e.id) : []
  const queued = readConsolidateQueue(host.root)
  const carried = (state.carry_ids ?? []).filter(id => typeof id === 'string')
  const sampled = seededSample(eligible.map(e => e.id).sort(), seed, sampleSize)
  return {
    focus: new Set([...changed, ...queued, ...carried, ...sampled]),
    nightly: { date: nightlySeed(now), changed_since: since, sampled_ids: sampled, queued_ids: queued, carried_in_ids: carried, max_changes: maxChanges },
  }
}

async function buildConsolidationPlan(host: ConsolidateHost, options: ConsolidatePlanOptions, now: Date): Promise<ConsolidationPlan> {
  const cfg = resolveConsolidateConfig(host.config)
  const threshold = options.threshold ?? cfg.threshold
  const seed = options.seed ?? nightlySeed(now)
  const corpus = await host.loadPrimary()
  const excluded: Record<string, number> = {}
  const eligible: Engram[] = []
  for (const e of corpus) {
    const why = host.consolidationExclusion(e)
    if (why) excluded[why] = (excluded[why] ?? 0) + 1
    else eligible.push(e)
  }
  const { vectors, missing } = await host.engramVectors(eligible, { embedMissing: options.embedMissing ?? true, disabled: host.embeddingsDisabled })
  const nightlyInfo = options.nightly
    ? buildNightlyFocus(host, eligible, seed, now, options.sampleSize ?? 200, cfg.nightly_max_changes)
    : undefined

  const byId = new Map(eligible.map(e => [e.id, e]))
  const items: ConsolidationItem[] = []
  for (const e of eligible) {
    const v = vectors.get(e.id)
    if (v) items.push({ id: e.id, block: blockKeyFor(e), v })
  }
  const pairs = candidatePairs(items, { threshold, seed, focus: nightlyInfo?.focus })
  const found = completeLinkageClusters(vectors, pairs, { threshold, maxSize: options.maxClusterSize ?? 8 })
  const { clusters, mixed, protectedCount } = buildPlanClusters(found, byId)

  const nightly = nightlyInfo?.nightly
  const kept = nightly ? clusters.slice(0, nightly.max_changes) : clusters
  if (nightly) nightly.carried_ids = clusters.slice(kept.length).flatMap(c => c.members.map(m => m.id))

  return {
    kind: CONSOLIDATION_PLAN_KIND,
    version: 1,
    plan_id: newPlanId(now, seed),
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    mode: options.nightly ? 'nightly' : 'full',
    threshold,
    seed,
    seed_source: options.seed ? 'given' : 'date',
    ...(nightly ? { nightly } : {}),
    stats: {
      rows: corpus.length,
      eligible: eligible.length,
      excluded,
      without_vector: missing.length,
      candidate_pairs: pairs.length,
      clusters_found: found.length,
      mixed_polarity: mixed,
      protected: protectedCount,
    },
    clusters: kept,
    progress: { decided: 0, pending: kept.length, complete: kept.length === 0, model_calls: 0, model_errors: 0 },
  }
}

async function decideClusters(
  host: ConsolidateHost,
  plan: ConsolidationPlan,
  llm: LlmFunction,
  batchSize: number,
  onProgress?: (plan: ConsolidationPlan) => void | Promise<void>,
): Promise<void> {
  const pending = plan.clusters.filter(c => c.decision === 'pending')
  const size = Math.max(1, batchSize)
  const rows = pending.length > 0 ? new Map((await host.loadPrimary()).map(e => [e.id, e])) : new Map<string, Engram>()
  const promptMember = (m: { id: string; statement: string }) => {
    const row = rows.get(m.id)
    const rationale = typeof row?.rationale === 'string' && row.rationale.trim() ? row.rationale : undefined
    const body = row ? structuredBodyOf(row) : undefined
    return { id: m.id, statement: m.statement, ...(rationale ? { rationale } : {}), ...(body ? { body } : {}) }
  }
  for (let i = 0; i < pending.length; i += size) {
    const batch = pending.slice(i, i + size)
    let answer: string
    try {
      plan.progress.model_calls++
      answer = await llm(buildConsolidationPrompt(batch.map(c => ({ members: c.members.map(promptMember) }))))
    } catch (err) {
      plan.progress.model_errors++
      plan.progress.last_error = err instanceof Error ? err.message : String(err)
      refreshProgress(plan)
      await onProgress?.(plan)
      return
    }
    const parsed = parseConsolidationResponse(answer, batch.length)
    batch.forEach((c, j) => {
      const d = parsed[j]
      if (d.decision === 'merge' || d.decision === 'split') { c.approved = false; delete c.approved_statement_hash }
      if (d.decision === 'merge') { c.decision = 'merge'; c.merged_statement = d.statement; c.reason = d.reason }
      else if (d.decision === 'split') { c.decision = 'split'; c.reason = d.reason }
    })
    refreshProgress(plan)
    plan.updated_at = host.now().toISOString()
    await onProgress?.(plan)
  }
}

/** Plan consolidation of near-duplicate clusters in the primary store. */
export async function consolidatePlan(target: ConsolidateTarget, options: ConsolidatePlanOptions = {}): Promise<ConsolidationPlan> {
  const host = toHost(target)
  host.remoteOnlyRefuseLocalStore('Planning a consolidation (run it outside the remote-only folder)')
  host.reloadConfigIfChanged()
  const now = options.now ?? host.now()
  let plan: ConsolidationPlan
  if (options.resumeFrom) {
    assertConsolidationPlan(options.resumeFrom)
    plan = structuredClone(options.resumeFrom)
  } else {
    plan = await buildConsolidationPlan(host, options, now)
  }
  if (options.llm) await decideClusters(host, plan, options.llm, options.batchSize ?? 8, options.onProgress)
  refreshProgress(plan)
  plan.updated_at = host.now().toISOString()
  finishNightlyPlan(host, plan)
  return plan
}

class ClusterSkip extends Error {
  constructor(readonly reason: 'drifted' | 'needs_approval', readonly detail: string) {
    super(detail)
  }
}

function loadClusterMembersForTx(
  host: ConsolidateHost,
  tx: { get(id: string): Engram | undefined },
  cluster: PlanCluster,
  statement: string,
): Engram[] {
  const members: Engram[] = []
  for (const m of cluster.members) {
    const row = tx.get(m.id)
    if (!row) throw new ClusterSkip('drifted', `${m.id} is gone`)
    if (host.consolidationExclusion(row)) throw new ClusterSkip('drifted', `${m.id} is no longer an active, current, local engram`)
    if (row.scope !== cluster.scope) throw new ClusterSkip('drifted', `${m.id} moved to scope ${row.scope}`)
    if (computeContentHash(row.statement) !== m.statement_hash) throw new ClusterSkip('drifted', `${m.id} was edited since the plan`)
    members.push(row)
  }
  // One block, re-derived from the rows: in a group scope every
  // member must still have one author — the planned one — so a plan
  // edited to add another author's row, or a row whose author changed,
  // never merges authors.
  const blocks = new Set(members.map(e => blockKeyFor(e)))
  if (blocks.size > 1 || (cluster.block !== undefined && !blocks.has(cluster.block))) {
    throw new ClusterSkip('drifted', cluster.scope.startsWith('group:')
      ? 'the members no longer share the planned author'
      : 'the members no longer share the planned block')
  }
  if (mixedPolarity(members)) throw new ClusterSkip('drifted', 'the members no longer share a polarity')
  if (clusterProtectedReasons(members).length > 0 && !approvalCovers(cluster, statement)) {
    throw new ClusterSkip('needs_approval', 'a member is pinned, locked or a prohibition, or a non-base member carries a body, rationale or dual coding')
  }
  return members
}

async function collectRemainingReferences(host: ConsolidateHost, from: Set<string>, mergedId: string): Promise<Array<{ id: string; references: string[] }>> {
  const stillReferencing: Array<{ id: string; references: string[] }> = []
  try {
    for (const row of await host.loadAll()) {
      if (from.has(row.id) || row.id === mergedId) continue
      const refs = referencesTo(row, from)
      if (refs.length > 0) stillReferencing.push({ id: row.id, references: refs })
    }
  } catch { /* report-only check */ }
  return stillReferencing
}

function recordMergedHistory(
  host: ConsolidateHost,
  memberIds: readonly string[],
  mergedId: string,
  now: string,
  changeId: string,
  planId: string,
  clusterId: string,
): void {
  for (const id of memberIds) {
    try {
      host.appendHistory({
        event: 'consolidated_into',
        engram_id: id,
        timestamp: now,
        data: { into: mergedId, change_id: changeId, plan_id: planId, cluster_id: clusterId },
        reason: 'store consolidation: merged near-copies into one engram',
      })
    } catch (err) {
      logger.warning(`[plur] consolidate: the consolidated_into history event for ${id} could not be written (${(err as Error).message})`)
    }
  }
}

export async function applyConsolidationCluster(
  target: ConsolidateTarget,
  plan: ConsolidationPlan,
  cluster: PlanCluster,
  statement: string,
  nowDate: Date,
  options: OwnerConfirmedOption = {},
): Promise<ConsolidateApplyResult['applied'][number] | { skip: 'drifted' | 'needs_approval' | 'refused'; detail?: string }> {
  const host = toHost(target)
  const now = nowDate.toISOString()
  const idsInUse = await host.idsInUse()
  const memberIds = cluster.members.map(m => m.id)
  const from = new Set(memberIds)
  let mergedId = ''
  const touched: string[] = []
  const change = host.beginChange(CONSOLIDATE_CHANGE_KIND, {
    plan_id: plan.plan_id, cluster_id: cluster.id, members: memberIds, merged_statement: statement,
  }, { ownerConfirmed: options.ownerConfirmed })
  let record: ChangeRecord
  try {
    record = await change.apply(tx => {
      const members = loadClusterMembersForTx(host, tx, cluster, statement)
      const all = tx.all()
      mergedId = generateEngramId(all, idsInUse, host.now())
      tx.put(mergeEngrams(members, { id: mergedId, statement, now, planId: plan.plan_id, clusterId: cluster.id }))
      for (const e of members) tx.put(retireInto(e, mergedId, now))
      for (const row of all) {
        if (from.has(row.id) || row.id === mergedId) continue
        const remapped = remapReferences(row, from, mergedId)
        if (!remapped || row.pack || parseNamespacedId(row.id) || host.isRemoteBackedScope(row.scope)) continue
        tx.put(remapped)
        touched.push(row.id)
      }
    })
  } catch (err) {
    if (err instanceof ClusterSkip) return { skip: err.reason, detail: err.detail }
    if (err instanceof ExtensionRefusedError) return { skip: 'refused', detail: err.message }
    if (isLockedMemoryError(err)) return { skip: 'needs_approval', detail: `${err.id} is locked; the owner confirms the merge in a terminal: plur consolidate --apply <plan> --yes` }
    throw err
  }
  host.rememberMintedId(mergedId)
  recordMergedHistory(host, memberIds, mergedId, now, record.id, plan.plan_id, cluster.id)
  const stillReferencing = await collectRemainingReferences(host, from, mergedId)
  return { cluster_id: cluster.id, change_id: record.id, merged_id: mergedId, retired: memberIds, touched, still_referencing: stillReferencing }
}

function precheckCluster(
  host: ConsolidateHost,
  cluster: PlanCluster,
  appliedClusters: Set<string>,
  appliedCount: number,
  limit: number,
): { ok: true; statement: string } | { ok: false; reason: ConsolidateSkipReason; detail?: string } {
  if (appliedClusters.has(cluster.id)) return { ok: false, reason: 'already_applied' }
  if (cluster.decision === 'split') return { ok: false, reason: 'split' }
  if (cluster.decision !== 'merge' || !cluster.merged_statement?.trim()) return { ok: false, reason: 'not_decided' }
  const admission = host.admitWrite({
    operation: 'merge', caller: 'plur.consolidateApply', statement: cluster.merged_statement, scope: cluster.scope,
  })
  if (!admission.ok) {
    if (admission.code === 'credential' || admission.code === 'scan_truncated') return { ok: false, reason: 'sensitive' }
    return { ok: false, reason: 'refused', detail: admission.reason }
  }
  const statement = admission.statement!
  if (cluster.requires_owner_approval && !approvalCovers(cluster, statement)) {
    const detail = cluster.approved === true ? 'the merged statement changed since it was approved' : cluster.protected_reasons.join(', ')
    return { ok: false, reason: 'needs_approval', detail }
  }
  if (appliedCount >= limit) return { ok: false, reason: 'limit' }
  if (polarityOf({ statement, polarity: null }) !== cluster.polarity) return { ok: false, reason: 'polarity_changed' }
  if (admission.offending.length > 0) return { ok: false, reason: 'sensitive' }
  if (host.isRemoteBackedScope(cluster.scope)) return { ok: false, reason: 'not_local', detail: cluster.scope }
  return { ok: true, statement }
}

/** Apply a consolidation plan as journalled, undoable changes. */
export async function consolidateApply(
  target: ConsolidateTarget,
  plan: ConsolidationPlan,
  options: ConsolidateApplyOptions = {},
): Promise<ConsolidateApplyResult> {
  const host = toHost(target)
  host.remoteOnlyRefuseLocalStore('Applying a consolidation (run it outside the remote-only folder)')
  assertConsolidationPlan(plan)
  host.reloadConfigIfChanged()
  if (!resolveConsolidateConfig(host.config).apply_enabled) throw new ConsolidateApplyDisabledError()
  host.assertChangeJournalSupported()
  const appliedClusters = new Set(
    readChangeJournal(host.root)
      .filter(r => r.kind === CONSOLIDATE_CHANGE_KIND && r.state === 'committed' && !r.undone_by && r.meta.plan_id === plan.plan_id)
      .map(r => String(r.meta.cluster_id)),
  )
  if (appliedClusters.size === 0 && options.limit !== 1) throw new ConsolidateTrialRequiredError(plan.plan_id)
  const limit = options.limit ?? Infinity
  const result: ConsolidateApplyResult = { plan_id: plan.plan_id, applied: [], skipped: [] }
  for (const cluster of plan.clusters) {
    const check = precheckCluster(host, cluster, appliedClusters, result.applied.length, limit)
    if (!check.ok) {
      result.skipped.push({ cluster_id: cluster.id, reason: check.reason, ...(check.detail ? { detail: check.detail } : {}) })
      continue
    }
    const outcome = await applyConsolidationCluster(host, plan, cluster, check.statement, options.now ?? host.now(), options)
    if ('skip' in outcome) {
      result.skipped.push({ cluster_id: cluster.id, reason: outcome.skip, ...(outcome.detail ? { detail: outcome.detail } : {}) })
    } else {
      result.applied.push(outcome)
      for (const m of host.dropQuotes(outcome.retired)) logger.warning(`[plur] consolidate: ${m}`)
    }
  }
  return result
}
