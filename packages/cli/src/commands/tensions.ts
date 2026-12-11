import { withLockedConfirmation } from '../lib/locked-confirm.js'
import { deriveFlags, LLM_FLAG_SPEC, parseFlags, type FlagSpec } from '../lib/parse-flags.js'
import { createPlur, type GlobalFlags } from '../plur.js'
import { remoteOnlyCommandRefusal } from '../lib/folder-gate.js'
import { shouldOutputJson, outputJson, outputText, outputInfo, exit } from '../output.js'
import type { LlmFunction } from '@plur-ai/core'
import { resolveLlmOrExit, missingLlmMessage } from '../lib/llm-bridge.js'

export const FLAG_SPEC = {
  scan: { flag: '--scan', kind: 'boolean' },
  noPersist: { flag: '--no-persist', kind: 'boolean' },
  scope: { flag: '--scope', kind: 'string' },
  domain: { flag: '--domain', kind: 'string' },
  minConfidence: { flag: '--min-confidence', kind: 'string' },
  maxPairs: { flag: '--max-pairs', kind: 'string' },
  batchSize: { flag: '--batch-size', kind: 'string' },
  temporalDiscount: { flag: '--temporal-discount', kind: 'boolean' },
  noTemporalDiscount: { flag: '--no-temporal-discount', kind: 'boolean' },
  status: { flag: '--status', kind: 'string' },
  winner: { flag: '--winner', kind: 'string' },
  ...LLM_FLAG_SPEC,
} as const satisfies FlagSpec

export const { FLAGS, FLAGS_WITH_VALUES } = deriveFlags(FLAG_SPEC)

/**
 * plur tensions — scan for contradictions, manage the tension lifecycle.
 *   plur tensions [--status all] [--json]   # list persisted tensions (default: unresolved)
 *   plur tensions --scan [--no-persist]     # LLM scan; NEW detections persisted (dry-run: none)
 *     scan filters/tuning: --scope, --domain, --min-confidence, --max-pairs,
 *     --batch-size 1 (no batching), --temporal-discount (off by default),
 *     --model, --llm-base-url, --llm-api-key
 *   plur tensions confirm|dismiss <id>      # real conflict | false positive (suppress pair)
 *   plur tensions resolve <id> --winner ENG-...   # keep winner, retire loser
 */
export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  const v = parsed.values
  const scan = v.scan
  const persist = !v.noPersist
  const scope = v.scope
  const domain = v.domain
  const minConfidence = v.minConfidence !== undefined ? parseFloat(v.minConfidence) : 0.7
  const maxPairs = v.maxPairs !== undefined ? parseInt(v.maxPairs, 10) : 50
  const batchSize = v.batchSize !== undefined ? parseInt(v.batchSize, 10) : 5
  // undefined → fall back to config (tensions.temporal_discount)
  const temporalDiscount: boolean | undefined = v.noTemporalDiscount ? false : v.temporalDiscount ? true : undefined
  const statusFilter = v.status
  const winner = v.winner
  const llmBaseUrl = v.llmBaseUrl
  const llmApiKey = v.llmApiKey
  const llmApiKeyEnv = v.llmApiKeyEnv
  const llmModel = v.model
  const llmCmd = v.llmCmd

  let action: 'confirm' | 'dismiss' | 'resolve' | undefined
  let tensionId: string | undefined
  for (const arg of parsed.positionals) {
    if ((arg === 'confirm' || arg === 'dismiss' || arg === 'resolve') && !action) action = arg
    else if (action && !tensionId && arg.startsWith('T-')) tensionId = arg
  }

  // List mode (no --scan, no lifecycle action) is read-only: the command only
  // reads persisted tensions and engrams, so a write-guarded engine prevents
  // lazy engine side-effects from mutating the store as a side-effect of a
  // query. Scan and lifecycle actions (confirm / dismiss / resolve) mutate
  // state and get a standard writable engine.
  const isListMode = !scan && !action
  const plur = createPlur(flags, { readonly: isListMode })

  // --- Lifecycle actions ---
  if (action) {
    if (!tensionId) {
      exit(1, `Usage: plur tensions ${action} <T-YYYY-MMDD-NNN>${action === 'resolve' ? ' --winner <engram-id>' : ''}`)
      return
    }
    try {
      if (action === 'confirm') {
        const [record] = await plur.tensionsForDisplay([plur.confirmTension(tensionId)])
        if (shouldOutputJson(flags)) { outputJson({ record }) } else {
          outputInfo(`Confirmed ${record.id} as a real conflict.`, flags)
          outputInfo(`Resolve it with: plur tensions resolve ${record.id} --winner <engram-id>`, flags)
        }
      } else if (action === 'dismiss') {
        const [record] = await plur.tensionsForDisplay([plur.dismissTension(tensionId)])
        if (shouldOutputJson(flags)) { outputJson({ record }) } else {
          outputInfo(`Dismissed ${record.id} — the pair is suppressed from future scans.`, flags)
        }
      } else {
        if (!winner) {
          exit(1, `Usage: plur tensions resolve ${tensionId} --winner <engram-id>`)
          return
        }
        const { record: resolved, retired_id } = await withLockedConfirmation(ownerConfirmed => plur.resolveTension(tensionId!, winner!, { ownerConfirmed }))
        const [record] = await plur.tensionsForDisplay([resolved])
        if (shouldOutputJson(flags)) { outputJson({ record, retired: retired_id }) } else {
          outputInfo(`Resolved ${record.id}: ${winner} wins, ${retired_id} retired.`, flags)
        }
      }
    } catch (err) {
      exit(1, `Error: ${(err as Error).message}`)
    }
    return
  }

  const engrams = await plur.list({ scope, domain, include_replaced: false })

  if (scan) {
    const refused = remoteOnlyCommandRefusal(flags, 'A tension scan sends memories to a model, which is not the team server')
    if (refused) exit(1, refused)
    // `allowEnvKeys`: the tension scan keeps its long-standing
    // OPENROUTER_API_KEY / OPENAI_API_KEY fallback for existing users.
    const llm: LlmFunction | undefined =
      resolveLlmOrExit({ llmCmd, baseUrl: llmBaseUrl, apiKey: llmApiKey, apiKeyEnv: llmApiKeyEnv, model: llmModel, allowEnvKeys: true })?.llm

    if (!llm) {
      exit(1, missingLlmMessage('tensions --scan', { allowEnvKeys: true }))
      return
    }

    if (!shouldOutputJson(flags)) {
      // Progress banner → suppressed by --quiet.
      outputInfo(`Scanning ${engrams.length} engrams for contradictions…`, flags)
      if (scope) outputInfo(`  scope: ${scope}`, flags)
      if (domain) outputInfo(`  domain: ${domain}`, flags)
      outputInfo(`  min-confidence: ${minConfidence}  max-pairs: ${maxPairs}  batch-size: ${batchSize}`, flags)
      outputInfo('', flags)
    }

    const { scanForTensions } = await import('@plur-ai/core')
    // config.yaml `tensions:` block supplies temporal defaults
    // (temporal_domains, snapshot_pairs, temporal_discount); an explicit
    // --temporal-discount / --no-temporal-discount flag overrides.
    const tensionsConfig = plur.getTensionsConfig()
    // Recorded pairs are excluded (suppress-list) and new detections
    // persisted, unless --no-persist (dry run).
    const result = await scanForTensions(engrams, llm, {
      min_confidence: minConfidence,
      max_pairs: maxPairs,
      batch_size: batchSize,
      temporal_domains: tensionsConfig.temporal_domains,
      snapshot_pairs: tensionsConfig.snapshot_pairs,
      measured_under_pairs: tensionsConfig.measured_under_pairs,
      temporal_discount: temporalDiscount ?? tensionsConfig.temporal_discount,
      ...(persist ? { exclude_pairs: new Set(plur.suppressedTensionPairKeys()) } : {}),
    })
    const persisted = persist && result.tensions.length > 0 ? await plur.recordTensions(result.tensions) : undefined

    if (shouldOutputJson(flags)) {
      outputJson({
        pairs_checked: result.pairs_checked,
        skipped: result.skipped,
        count: result.new_tensions,
        ...(persisted ? { persisted_new: persisted.new_count } : {}),
        tensions: result.tensions.map((t, idx) => ({
          ...(persisted ? { tension_id: persisted.records[idx].id, category: persisted.records[idx].category } : {}),
          engram_a: { id: t.id_a, statement: t.statement_a },
          engram_b: { id: t.id_b, statement: t.statement_b },
          confidence: t.confidence,
          reason: t.reason,
          ...(t.days_apart !== undefined ? { days_apart: t.days_apart } : {}),
          ...(t.raw_confidence !== undefined ? { raw_confidence: t.raw_confidence } : {}),
        })),
      })
      return
    }

    outputText(`Checked: ${result.pairs_checked} candidate pairs`)
    if (result.skipped.measured_under > 0) {
      outputText(`Skipped: ${result.skipped.measured_under} same-store measurement pair(s) with differing measured_under (tensions.measured_under_pairs: floor judges them)`)
    }
    outputText(`Found:   ${result.new_tensions} tension${result.new_tensions === 1 ? '' : 's'} (confidence >= ${minConfidence})`)
    if (persisted) outputText(`Persisted: ${persisted.new_count} new record${persisted.new_count === 1 ? '' : 's'}`)
    outputText('')

    if (result.tensions.length === 0) {
      outputText('No contradictions detected.')
      return
    }

    result.tensions.forEach((t, idx) => {
      const rid = persisted ? ` ${persisted.records[idx].id} (${persisted.records[idx].category})` : ''
      const tempNote = t.days_apart !== undefined ? `, ${t.days_apart} day${t.days_apart === 1 ? '' : 's'} apart` : ''
      const rawNote = t.raw_confidence !== undefined ? `, raw: ${t.raw_confidence.toFixed(2)}` : ''
      outputText(`── TENSION${rid} (confidence: ${t.confidence.toFixed(2)}${rawNote}${tempNote}) ──`)
      outputText(`  A [${t.id_a}]: ${t.statement_a}`)
      outputText(`  B [${t.id_b}]: ${t.statement_b}`)
      outputText(`  Reason: ${t.reason}`)
      outputText('')
    })

    // Next-step hints → suppressed by --quiet; the findings above stay.
    outputInfo('Next steps:', flags)
    outputInfo('  plur tensions confirm <T-id>                       # real conflict', flags)
    outputInfo('  plur tensions dismiss <T-id>                       # false positive, suppress', flags)
    outputInfo('  plur tensions resolve <T-id> --winner <engram-id>  # keep winner, retire loser', flags)
    return
  }

  // --- List mode: persisted tension records ---
  const records = await plur.tensionsForDisplay(statusFilter === 'all'
    ? plur.listTensions()
    : plur.listTensions({ status: statusFilter ? [statusFilter as any] : ['detected', 'confirmed'] }))

  // Legacy relations.conflicts pairs (unvalidated importer heuristics) shown separately.
  const legacy: Array<{
    engram_a: { id: string; statement: string }
    engram_b: { id: string; statement: string }
    detected_at: string
  }> = []
  const seen = new Set<string>()
  for (const engram of engrams) {
    if (!engram.relations?.conflicts?.length) continue
    for (const conflictId of engram.relations.conflicts) {
      const pairKey = [engram.id, conflictId].sort().join(':')
      if (seen.has(pairKey)) continue
      seen.add(pairKey)
      const other = engrams.find(e => e.id === conflictId)
      if (!other) continue
      legacy.push({
        engram_a: { id: engram.id, statement: engram.statement },
        engram_b: { id: other.id, statement: other.statement },
        detected_at: engram.activation.last_accessed,
      })
    }
  }

  if (shouldOutputJson(flags)) {
    outputJson({ tensions: records, count: records.length, ...(legacy.length > 0 ? { legacy_conflicts: legacy } : {}) })
    return
  }

  if (records.length === 0 && legacy.length === 0) {
    outputText('No persisted tensions. Run `plur tensions --scan` to detect contradictions.')
    return
  }

  if (records.length > 0) {
    outputText(`Tensions: ${records.length}`)
    outputText('')
    for (const r of records) {
      outputText(`── ${r.id} [${r.status}, ${r.category}] (confidence: ${r.confidence.toFixed(2)}) ──`)
      outputText(`  A [${r.engram_a}]: ${r.statement_a}`)
      outputText(`  B [${r.engram_b}]: ${r.statement_b}`)
      outputText(`  Reason: ${r.reason}`)
      if (r.status === 'resolved') outputText(`  Resolved: ${r.resolved_by} won (${r.resolved_at})`)
      outputText('')
    }
  }

  if (legacy.length > 0) {
    outputText(`Legacy conflict refs (unvalidated heuristics): ${legacy.length}`)
    outputText('  Run `plur tensions --scan` to judge them, or purge via the plur_tensions_purge MCP tool.')
    outputText('')
    for (const t of legacy) {
      outputText(`  A [${t.engram_a.id}]: ${t.engram_a.statement}`)
      outputText(`  B [${t.engram_b.id}]: ${t.engram_b.statement}`)
      outputText('')
    }
  }
}
