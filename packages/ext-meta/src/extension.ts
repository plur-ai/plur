import {
  confidenceBand,
  type Engram,
  type ExtensionOperationDefinition,
  type JobContext,
  type PlurExtension,
} from '@plur-ai/core'
import { isMetaEngram, metaFieldOf } from './meta-field.js'
import { extractMetaEngrams } from './pipeline.js'
import { validateMetaEngram } from './validation.js'
import { VERSION } from './version.js'

function summarizeMeta(engram: Engram): Record<string, unknown> {
  const mf = metaFieldOf(engram)
  const composite = mf?.confidence?.composite ?? 0
  return {
    id: engram.id,
    statement: engram.statement,
    domain: engram.domain,
    template: mf?.structure?.template,
    hierarchy_level: mf?.hierarchy?.level ?? 'mop',
    status: mf?.status === 'retired' || engram.status === 'retired' ? 'retired' : 'active',
    confidence: composite,
    confidence_band: confidenceBand(composite),
    evidence_count: mf?.confidence?.evidence_count ?? 0,
    domain_count: mf?.confidence?.domain_count ?? 0,
    validated_domains: mf?.domain_coverage?.validated ?? [],
  }
}

function optString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key]
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function optNumber(args: Record<string, unknown>, key: string, fallback: number): number {
  const v = args[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

async function persistDraftMetas(metas: Engram[], ctx: JobContext): Promise<number> {
  let saved = 0
  for (const m of metas) {
    const mf = metaFieldOf(m)
    await ctx.memory.learn(m.statement, {
      type: 'behavioral',
      scope: m.scope,
      domain: m.domain ?? 'meta',
      tags: m.tags?.length ? m.tags : ['meta-engram'],
      source: 'extension:plur-meta',
      ...(mf ? { slot: mf } : {}),
    })
    saved++
  }
  return saved
}

async function runExtract(args: Record<string, unknown>, ctx: JobContext): Promise<Record<string, unknown>> {
  const domain = optString(args, 'domain')
  const scope = optString(args, 'scope')
  const dryRun = args.dry_run === true
  const runValidation = args.run_validation === true
  const embeddings = args.embeddings === true

  const all = await ctx.memory.list({ scope, domain })
  const existingMetas = all.filter(isMetaEngram)
  const sources = all.filter(e => !isMetaEngram(e))
  const result = await extractMetaEngrams(sources, ctx.llm, {
    run_validation: runValidation,
    existing_metas: existingMetas,
    embeddings,
  })
  const saved = dryRun ? 0 : await persistDraftMetas(result.results, ctx)
  return {
    engrams_analyzed: result.engrams_analyzed,
    clusters_found: result.clusters_found,
    alignments_passed: result.alignments_passed,
    meta_engrams_extracted: result.meta_engrams_extracted,
    rejected_as_platitudes: result.rejected_as_platitudes,
    duration_ms: result.duration_ms,
    dry_run: dryRun,
    saved,
    results: result.results.map(summarizeMeta),
  }
}

const listOp: ExtensionOperationDefinition = {
  description: 'List stored meta-engrams filtered by domain, hierarchy level, and minimum confidence',
  async run(args, ctx) {
    const domain = optString(args, 'domain')
    const level = optString(args, 'hierarchy_level')
    const minConfidence = optNumber(args, 'min_confidence', 0)
    const limit = Math.max(1, optNumber(args, 'limit', 20))
    const all = await ctx.memory.list()
    const metas = all.filter(isMetaEngram)
    const filtered = metas.filter(m => {
      const mf = metaFieldOf(m)
      if (!mf) return false
      if ((mf.confidence?.composite ?? 0) < minConfidence) return false
      if (level && mf.hierarchy?.level !== level) return false
      if (domain && !m.domain?.startsWith(domain)) return false
      return true
    }).slice(0, limit)
    return { results: filtered.map(summarizeMeta), count: filtered.length, total_meta_engrams: metas.length }
  },
}

const extractOp: ExtensionOperationDefinition = {
  description: 'Extract cross-domain meta-engrams using the 6-stage structural pipeline',
  timeout_ms: 120_000,
  run: runExtract,
}

const validateOp: ExtensionOperationDefinition = {
  description: 'Validate a meta-engram template against engrams from a target domain',
  timeout_ms: 60_000,
  async run(args, ctx) {
    const metaId = optString(args, 'meta_engram_id')
    const testDomain = optString(args, 'test_domain')
    if (!metaId || !testDomain) throw new Error('validate requires "meta_engram_id" and "test_domain"')
    const meta = await ctx.memory.getById(metaId)
    if (!meta) throw new Error(`Meta-engram not found: ${metaId}`)
    const testEngrams = await ctx.memory.list({ domain: testDomain })
    // The read is the extension's own copy, so a legacy META- field validated
    // here is moved into the slot; `structured_data.meta` itself is not written.
    const result = await validateMetaEngram(meta, testEngrams, testDomain, ctx.llm)
    const updatedMeta = metaFieldOf(meta)
    if (updatedMeta) await ctx.memory.update(meta.id, { slot: updatedMeta })
    const composite = updatedMeta?.confidence?.composite ?? 0
    return {
      ...(result.retired ? {
        retired: true,
        note: `Meta-engram ${result.meta_engram_id} failed in a third domain and is marked retired in its plur-meta record. ` +
          'An extension cannot retire a memory: retire it yourself (plur forget) to stop it being injected.',
      } : {}),
      meta_engram_id: result.meta_engram_id,
      test_domain: result.test_domain,
      prediction_held: result.prediction_held,
      matching_engram_id: result.matching_engram_id,
      alignment_score: result.alignment_score,
      rationale: result.rationale,
      status: updatedMeta?.status === 'retired' ? 'retired' : 'active',
      updated_confidence: composite,
      updated_confidence_band: confidenceBand(composite),
    }
  },
}

/** First-party PLUR extension for cross-domain meta-engram extraction and validation. */
export const plurMetaExtension: PlurExtension = {
  apiVersion: 1,
  name: 'plur-meta',
  version: VERSION,
  operations: {
    list: listOp,
    extract: extractOp,
    validate: validateOp,
  },
  jobs: [
    {
      name: 'extract-meta',
      schedule: '0 4 * * 0',
      timeout_ms: 300_000,
      run: ctx => runExtract({ dry_run: false, embeddings: false }, ctx),
    },
  ],
  checks: [
    {
      name: 'meta-inventory',
      async run(ctx) {
        const all = await ctx.memory.list()
        const count = all.filter(isMetaEngram).length
        return { status: 'ok', detail: `${count} meta-engram(s) stored` }
      },
    },
  ],
}

export default plurMetaExtension
