import type { AfterServeEvent, BeforeServeRequest, HookContext, JobContext, PlurExtension } from '@plur-ai/core'

export type ModelTier = 'fast' | 'balanced' | 'reasoning'

export interface RouteRecommendation {
  tier: ModelTier
  model: string
  reason: string
}

const DEFAULT_MODELS: Record<ModelTier, string> = {
  fast: 'haiku',
  balanced: 'sonnet',
  reasoning: 'opus',
}

export function chooseModelTier(prompt: string, servedCount: number): RouteRecommendation {
  const words = prompt.trim().split(/\s+/).filter(Boolean).length
  const complexCue = /\b(architect|security|formal|proof|migration|refactor|distributed|concurrency)\b/i.test(prompt)
  if (complexCue || words > 60 || servedCount >= 8) {
    return { tier: 'reasoning', model: DEFAULT_MODELS.reasoning, reason: 'high-complexity task or dense memory context' }
  }
  if (words <= 12 && servedCount <= 2) {
    return { tier: 'fast', model: DEFAULT_MODELS.fast, reason: 'short lookup with light memory context' }
  }
  return { tier: 'balanced', model: DEFAULT_MODELS.balanced, reason: 'standard multi-step task' }
}

async function onBeforeServe(event: BeforeServeRequest, ctx: HookContext) {
  const tier = typeof ctx.hints.tier === 'string' ? ctx.hints.tier : undefined
  if (tier === 'fast' && (event.limit ?? 10) > 5) {
    return { limit: 5, data: { capped_for_tier: 'fast' } }
  }
  return undefined
}

async function onAfterServe(event: AfterServeEvent, ctx: HookContext): Promise<void> {
  const rec = chooseModelTier(event.task, event.items.length)
  await ctx.records.append('serve-routes', {
    operation: event.operation,
    served: event.items.length,
    recommended_tier: rec.tier,
    recommended_model: rec.model,
  })
}

async function runRoute(args: Record<string, unknown>, ctx: JobContext): Promise<Record<string, unknown>> {
  const task = typeof args.task === 'string' ? args.task : ''
  const recalled = task ? await ctx.memory.recall(task, { limit: 10 }) : []
  const rec = chooseModelTier(task, recalled.length)
  return { ...rec, memory_matches: recalled.length }
}

async function runStats(ctx: JobContext): Promise<Record<string, unknown>> {
  const rows = await ctx.records.list('serve-routes', { limit: 500 })
  const byTier: Record<ModelTier, number> = { fast: 0, balanced: 0, reasoning: 0 }
  for (const r of rows) {
    const tier = (r.data as { recommended_tier?: ModelTier })?.recommended_tier
    if (tier && tier in byTier) byTier[tier] += 1
  }
  return { total_serves: rows.length, by_tier: byTier }
}

/** Reference PLUR extension (#1963): serve-aware model routing via beforeServe, afterServe, and operations. */
export const modelRouterExample: PlurExtension = {
  apiVersion: 1,
  name: 'example-model-router',
  // Equal to "version" in your package.json: PLUR refuses to load an extension whose code and package versions differ.
  version: '0.26.0',
  hooks: {
    beforeServe: onBeforeServe,
    afterServe: onAfterServe,
  },
  operations: {
    route: {
      description: 'Recommend a model tier for a task based on prompt complexity and recalled memory density',
      run: runRoute,
    },
    stats: {
      description: 'Summarize recorded model-tier recommendations across served queries',
      run: (_args, ctx) => runStats(ctx),
    },
  },
}

export default modelRouterExample
