import {
  type Engram,
  type ExtensionOperationDefinition,
  type JobContext,
  type PlurExtension,
} from '@plur-ai/core'
import {
  blockKeyFor,
  buildConsolidationPrompt,
  clusterProtectedReasons,
  mixedPolarity,
  parseConsolidationResponse,
  polarityOf,
  structuredBodyOf,
} from './consolidate.js'
import { readConsolidateQueue } from './runner.js'

const VERSION = '0.26.0'

function optNumber(args: Record<string, unknown>, key: string, fallback: number): number {
  const v = args[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function buildPairAdjacency(
  byId: ReadonlyMap<string, Engram>,
  pairs: ReadonlyArray<{ a: string; b: string; score: number }>,
  threshold: number,
): Map<string, Map<string, number>> {
  const adj = new Map<string, Map<string, number>>()
  for (const p of pairs) {
    if (p.score < threshold) continue
    const ea = byId.get(p.a)
    const eb = byId.get(p.b)
    if (!ea || !eb || blockKeyFor(ea) !== blockKeyFor(eb)) continue
    if (!adj.has(p.a)) adj.set(p.a, new Map())
    if (!adj.has(p.b)) adj.set(p.b, new Map())
    adj.get(p.a)!.set(p.b, p.score)
    adj.get(p.b)!.set(p.a, p.score)
  }
  return adj
}

function worstLinkToGroup(
  adj: ReadonlyMap<string, Map<string, number>>,
  group: readonly string[],
  cand: string,
  threshold: number,
): number | null {
  let worst = Infinity
  for (const m of group) {
    const s = adj.get(m)?.get(cand)
    if (s === undefined || s < threshold) return null
    if (s < worst) worst = s
  }
  return worst
}

function growPairClique(
  adj: ReadonlyMap<string, Map<string, number>>,
  seed: { a: string; b: string; score: number },
  used: ReadonlySet<string>,
  threshold: number,
  maxSize: number,
): { group: string[]; minSim: number } {
  const group = [seed.a, seed.b]
  let minSim = seed.score
  for (const cand of adj.get(seed.a)?.keys() ?? []) {
    if (group.length >= maxSize || used.has(cand) || group.includes(cand)) continue
    const worst = worstLinkToGroup(adj, group, cand, threshold)
    if (worst !== null) {
      group.push(cand)
      if (worst < minSim) minSim = worst
    }
  }
  return { group, minSim }
}

function buildExtensionClusters(
  engrams: Engram[],
  pairs: ReadonlyArray<{ a: string; b: string; score: number }>,
  threshold: number,
  maxSize: number,
): Array<{ members: Engram[]; min_similarity: number }> {
  const byId = new Map(engrams.map(e => [e.id, e]))
  const adj = buildPairAdjacency(byId, pairs, threshold)
  const used = new Set<string>()
  const out: Array<{ members: Engram[]; min_similarity: number }> = []
  const sorted = [...pairs].filter(p => p.score >= threshold).sort((x, y) => y.score - x.score)
  for (const seed of sorted) {
    if (used.has(seed.a) || used.has(seed.b) || !adj.get(seed.a)?.has(seed.b)) continue
    const { group, minSim } = growPairClique(adj, seed, used, threshold, maxSize)
    const members = group.map(id => byId.get(id)!).sort((x, y) => (x.id < y.id ? -1 : 1))
    if (mixedPolarity(members)) continue
    for (const id of group) used.add(id)
    out.push({ members, min_similarity: Number(minSim.toFixed(4)) })
  }
  return out
}

async function runPreview(args: Record<string, unknown>, ctx: JobContext): Promise<Record<string, unknown>> {
  if (ctx.remoteOnly) {
    throw new Error('plur-consolidate: consolidation is disabled in remote-only folders')
  }
  const threshold = optNumber(args, 'threshold', 0.85)
  const limit = Math.min(200, Math.max(2, optNumber(args, 'limit', 200)))
  const scope = typeof args.scope === 'string' && args.scope.trim() ? args.scope.trim() : undefined
  const active = (await ctx.memory.list({ scope, limit })).filter(e => e.status === 'active' && !e.pack)
  const ids = active.map(e => e.id)
  if (ids.length < 2) return { mode: 'none', analyzed: ids.length, clusters: [] }
  const sim = await ctx.memory.similarity(ids)
  const found = buildExtensionClusters(active, sim.pairs, threshold, 8)
  return {
    mode: sim.mode,
    analyzed: active.length,
    cluster_count: found.length,
    clusters: found.map((c, idx) => ({
      id: `K-${String(idx + 1).padStart(4, '0')}`,
      scope: c.members[0].scope,
      polarity: polarityOf(c.members[0]),
      min_similarity: c.min_similarity,
      protected_reasons: clusterProtectedReasons(c.members),
      members: c.members.map(m => ({ id: m.id, statement: m.statement })),
    })),
  }
}

async function runPlan(args: Record<string, unknown>, ctx: JobContext): Promise<Record<string, unknown>> {
  const preview = await runPreview(args, ctx)
  const clusters = preview.clusters as Array<{
    id: string; scope: string; polarity: string; min_similarity: number; protected_reasons: string[]
    members: Array<{ id: string; statement: string }>
  }>
  if (clusters.length === 0) return { ...preview, decisions: [] }
  const allById = new Map((await ctx.memory.list({ limit: 200 })).map(e => [e.id, e]))
  const promptClusters = clusters.slice(0, 8).map(c => ({
    members: c.members.map(m => {
      const row = allById.get(m.id)
      const rationale = typeof row?.rationale === 'string' && row.rationale.trim() ? row.rationale : undefined
      const body = row ? structuredBodyOf(row) : undefined
      return { id: m.id, statement: m.statement, ...(rationale ? { rationale } : {}), ...(body ? { body } : {}) }
    }),
  }))
  const reply = await ctx.llm(buildConsolidationPrompt(promptClusters))
  const decisions = parseConsolidationResponse(reply, promptClusters.length)
  return {
    ...preview,
    decisions: promptClusters.map((_, i) => ({ cluster_id: clusters[i].id, ...decisions[i] })),
  }
}

const previewOp: ExtensionOperationDefinition = {
  description: 'Inspect near-duplicate memory clusters without modifying the store',
  run: runPreview,
}

const planOp: ExtensionOperationDefinition = {
  description: 'Build near-duplicate clusters and request MERGE/SPLIT decisions from the host LLM',
  timeout_ms: 120_000,
  run: runPlan,
}

/** First-party PLUR extension for store consolidation planning and near-duplicate hygiene. */
export const plurConsolidateExtension: PlurExtension = {
  apiVersion: 1,
  name: 'plur-consolidate',
  version: VERSION,
  needsLocalRecords: true,
  operations: {
    preview: previewOp,
    plan: planOp,
  },
  jobs: [
    {
      name: 'nightly-plan',
      schedule: '0 3 * * *',
      timeout_ms: 300_000,
      run: ctx => runPreview({ threshold: 0.85 }, ctx),
    },
  ],
  checks: [
    {
      name: 'consolidation-queue',
      async run(ctx) {
        if (ctx.remoteOnly) {
          return { status: 'ok', detail: 'skipped in remote-only folder' }
        }
        const queued = readConsolidateQueue(ctx.home)
        return {
          status: queued.length > 50 ? 'warn' : 'ok',
          detail: `${queued.length} queued near-paraphrase id(s)`,
        }
      },
    },
  ],
}

export default plurConsolidateExtension
