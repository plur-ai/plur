import { RERANKER_NAMES, type RerankerName } from '@plur-ai/core'
import { createPlur, type GlobalFlags } from '../plur.js'
import { outputText, outputInfo, outputJson, shouldOutputJson, exit } from '../output.js'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {
  reranker: { flag: '--reranker', kind: 'string' },
  sample: { flag: '--sample', kind: 'string' },
  seed: { flag: '--seed', kind: 'string' },
  force: { flag: '--force', kind: 'boolean' },
} as const satisfies FlagSpec

/**
 * plur rerank-eval — per-store reranker self-eval gate: probes synthesized from this
 * store's engrams compare the cross-encoder against RRF-only (cross-encoders can hurt
 * out of domain). The verdict is cached in `<store>/.reranker-eval.json` (stale after
 * 7 days or >20% size drift) and surfaced by plur_doctor. ADVISORY: a harmful verdict
 * never disables reranking; it exits 1 so scripts can gate on it.
 * Usage:
 *   plur rerank-eval [--reranker <name>] [--sample N] [--seed N] [--force]
 */
export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  const usage = 'Usage: plur rerank-eval [--reranker <name>] [--sample N] [--seed N] [--force]'
  if (parsed.unknown.length > 0) exit(1, `Unknown argument: ${parsed.unknown[0]}\n${usage}`)
  if (parsed.positionals.length > 0) exit(1, `Unknown argument: ${parsed.positionals[0]}\n${usage}`)
  if (parsed.error) exit(1, `${parsed.error}\n${usage}`)
  const { reranker, force } = parsed.values
  const sample = parsed.values.sample !== undefined ? Number.parseInt(parsed.values.sample, 10) : undefined
  const seed = parsed.values.seed !== undefined ? Number.parseInt(parsed.values.seed, 10) : undefined

  if (reranker !== undefined && (!RERANKER_NAMES.includes(reranker as RerankerName) || reranker === 'off')) {
    const usable = RERANKER_NAMES.filter(n => n !== 'off')
    exit(1, `Unknown reranker "${reranker}". Known: ${usable.join(', ')}`)
  }
  if (sample !== undefined && (!Number.isFinite(sample) || sample < 1)) {
    exit(1, '--sample must be a positive integer')
  }

  const plur = createPlur(flags)
  let outcome: Awaited<ReturnType<typeof plur.rerankerSelfEval>>
  try {
    outcome = await plur.rerankerSelfEval({
      reranker: reranker as RerankerName | undefined,
      sample,
      seed,
      force,
    })
  } catch (err) {
    exit(1, `rerank-eval failed: ${(err as Error).message}`)
  }

  const { result, cached } = outcome
  if (shouldOutputJson(flags)) {
    outputJson({ ...result, cached })
  } else {
    const sign = result.delta_mrr >= 0 ? '+' : ''
    // Banner → suppressed by --quiet; the eval report below is primary.
    outputInfo(`plur rerank-eval — per-store reranker self-eval${cached ? ' [cached]' : ''}`, flags)
    outputInfo('', flags)
    outputText(`  Reranker:   ${result.reranker} (${result.model_id})`)
    outputText(`  Evaluated:  ${result.evaluated_at}`)
    outputText(`  Store:      ${result.engram_count} active engrams, ${result.eligible_count} probe-eligible`)
    outputText(`  Probes:     ${result.scored_probes}/${result.sample_size} scored (top-${result.top_k} pool, seed ${result.seed})`)
    outputText(`  MRR:        RRF-only ${result.rrf_mrr.toFixed(3)} → reranked ${result.rerank_mrr.toFixed(3)} (Δ ${sign}${result.delta_mrr.toFixed(3)})`)
    outputText(`  Hit@1:      ${(result.rrf_hit1 * 100).toFixed(0)}% → ${(result.rerank_hit1 * 100).toFixed(0)}%`)
    outputText(`  Moves:      ${result.promotions} promoted, ${result.demotions} demoted`)
    outputText(`  Latency:    ~${result.mean_rerank_ms.toFixed(0)}ms cross-encoder time per probe`)
    outputText('')
    outputText(`  Verdict:    ${result.verdict.toUpperCase()}`)
    if (result.verdict === 'harmful') {
      outputText('')
      outputText('  ⚠  The reranker demotes known-relevant engrams on THIS store (out-of-domain).')
      outputText('     Advisory only — reranking stays enabled. Consider unsetting PLUR_RERANKER.')
    } else if (result.verdict === 'insufficient-data') {
      outputText('')
      outputText('  ○  Too few probe-eligible engrams for a verdict — grow the store and re-run.')
    }
  }

  process.exit(result.verdict === 'harmful' ? 1 : 0)
}
