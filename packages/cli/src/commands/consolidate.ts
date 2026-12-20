import { confirmLockedChange, withLockedConfirmation } from '../lib/locked-confirm.js'
import { existsSync, readFileSync } from 'fs'
import { join, resolve } from 'path'
import {
  ChangeJournalError,
  CONSOLIDATE_CHANGE_KIND,
  checkOwnerTerminal,
} from '@plur-ai/core'
import {
  approvalCovers,
  assertConsolidationPlan,
  ConsolidateError,
  consolidateApply,
  consolidatePlan,
  type ConsolidationPlan,
} from '@plur-ai/ext-consolidate'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, outputInfo, exit } from '../output.js'
import { resolveLlmOrExit, missingLlmMessage, type LlmBridgeOptions } from '../lib/llm-bridge.js'
import { requirePinPolicyConfirmation, confirmUndoPins } from '../lib/pin-confirm.js'
import { emitPlan } from '../lib/journal-cli.js'
import { deriveFlags, LLM_FLAG_SPEC, parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {
  plan: { flag: '--plan', kind: 'boolean' },
  out: { flag: '--out', kind: 'string' },
  nightly: { flag: '--nightly', kind: 'boolean' },
  fresh: { flag: '--fresh', kind: 'boolean' },
  noModel: { flag: '--no-model', kind: 'boolean' },
  batchSize: { flag: '--batch-size', kind: 'string' },
  sample: { flag: '--sample', kind: 'string' },
  apply: { flag: '--apply', kind: 'string' },
  limit: { flag: '--limit', kind: 'string' },
  yes: { flag: '--yes', kind: 'boolean' },
  undo: { flag: '--undo', kind: 'string' },
  ...LLM_FLAG_SPEC,
} as const satisfies FlagSpec

export const { FLAGS, FLAGS_WITH_VALUES } = deriveFlags(FLAG_SPEC)

const USAGE = `Usage:
  plur consolidate --plan [--out <file>] [--nightly] [--fresh] [--no-model]
                   [--llm-cmd "<command>"] [--batch-size N] [--sample N]
  plur consolidate --apply <file> [--limit N] --yes
  plur consolidate --undo <change-id>

  --plan     Find clusters of near-copies (same scope; complete linkage at
             consolidate.threshold, default 0.85) and ask the host model per
             cluster whether to MERGE (into one statement) or SPLIT. Writes a
             proposal file (default <store>/consolidate-plan.json) and changes
             nothing in the store. If the file holds an unfinished plan, it is
             resumed; --fresh starts over.
  --nightly  Only engrams changed since the last nightly run, queued
             near-paraphrases and a sample seeded from today's date; at most
             consolidate.nightly_max_changes clusters.
  --apply    Merge the clusters the model said MERGE: write the merged engram,
             retire the originals (never deleted), one undoable change each.
             Needs consolidate.apply_enabled: true and --yes; the first apply
             of a plan must be --limit 1 (a one-item trial). Clusters holding
             a pinned, locked or prohibition engram need "approved": true in
             the file.
  --undo     Undo one applied cluster by its change id.

  The model: --llm-cmd "<command>" (the prompt goes to its stdin, its stdout
  is the answer, e.g. --llm-cmd "claude -p"), or PLUR_LLM_CMD, or
  --llm-base-url (https)/--llm-api-key-env/--model (OpenAI-compatible). An API key in
  the environment is never used on its own. --no-model plans without one
  (every cluster stays pending).`

function readPlan(path: string): ConsolidationPlan {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    exit(1, `Cannot read the plan file ${path}: ${(err as Error).message}`)
  }
  try {
    assertConsolidationPlan(raw)
  } catch (err) {
    exit(1, `${path}: ${(err as Error).message}`)
  }
  return raw as ConsolidationPlan
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  if (parsed.unknown.length > 0) exit(1, `Unknown argument: ${parsed.unknown[0]}\n${USAGE}`)
  if (parsed.positionals.length > 0) exit(1, `Unknown argument: ${parsed.positionals[0]}\n${USAGE}`)
  if (parsed.error) exit(1, `${parsed.error}\n${USAGE}`)
  const v = parsed.values
  const num = (name: string, raw: string | undefined): number | undefined => {
    if (raw === undefined) return undefined
    const n = Number(raw)
    if (!raw || !Number.isInteger(n) || n < 1) exit(1, `${name} needs a whole number of at least 1.\n${USAGE}`)
    return n
  }
  const { plan, out, nightly, fresh, noModel, apply: applyFile, yes, undo } = v
  const batchSize = num('--batch-size', v.batchSize)
  const sample = num('--sample', v.sample)
  const limit = num('--limit', v.limit)
  const llm: LlmBridgeOptions = {
    ...(v.llmCmd !== undefined ? { llmCmd: v.llmCmd } : {}),
    ...(v.llmBaseUrl !== undefined ? { baseUrl: v.llmBaseUrl } : {}),
    ...(v.llmApiKey !== undefined ? { apiKey: v.llmApiKey } : {}),
    ...(v.llmApiKeyEnv !== undefined ? { apiKeyEnv: v.llmApiKeyEnv } : {}),
    ...(v.model !== undefined ? { model: v.model } : {}),
  }
  const modes = [plan || nightly, applyFile !== undefined, undo !== undefined].filter(Boolean).length
  if (modes !== 1) exit(1, USAGE)

  const plur = createPlur(flags)
  const json = shouldOutputJson(flags)

  if (undo !== undefined) {
    if (!undo) exit(1, USAGE)
    const change = plur.getChange(undo)
    if (!change) exit(1, `No change ${undo} in the change journal.`)
    if (change.kind !== CONSOLIDATE_CHANGE_KIND) exit(1, `${undo} is a "${change.kind}" change, not a consolidation; undo it with the command that made it.`)
    // Undoing a merge brings pinned originals back into force.
    await confirmUndoPins(plur, change)
    try {
      const record = await withLockedConfirmation(ownerConfirmed => plur.undoChange(undo!, { ownerConfirmed }))
      if (json) outputJson({ success: true, undone: undo, undo_change: record.id, restored: record.rows.map(r => r.id) })
      else outputText(`Undone ${undo}: restored ${record.rows.length} engram(s) (${record.rows.map(r => r.id).join(', ')}).`)
    } catch (err) {
      if (err instanceof ChangeJournalError) exit(1, err.message)
      throw err
    }
    return
  }

  if (applyFile !== undefined) {
    if (!applyFile) exit(1, USAGE)
    if (yes) await requirePinPolicyConfirmation(plur, `Apply the consolidation plan ${applyFile}`)
    const path = resolve(applyFile)
    const p = readPlan(path)
    if (!yes) {
      const ready = p.clusters.filter(c => c.decision === 'merge' && (!c.requires_owner_approval || approvalCovers(c, c.merged_statement ?? ''))).length
      exit(1, `Refusing to apply without --yes. ${ready} cluster(s) in ${path} are ready to merge; review the file, then run:\n  plur consolidate --apply ${applyFile} --limit 1 --yes`)
    }
    let res
    try {
      // Asked only where an answer is possible; without a terminal the locked clusters are skipped, each with the reason.
      const locked = p.clusters.find(c => c.decision === 'merge' && c.protected_reasons.includes('locked') && approvalCovers(c, c.merged_statement ?? ''))
      const ask = locked !== undefined && checkOwnerTerminal({ what: 'Merging locked memories' }).ok
      if (ask) await confirmLockedChange(locked.members.map(m => m.id).join(', '), 'merging it with its near-copies', `plur consolidate --apply ${applyFile} --yes`)
      res = await consolidateApply(plur, p, { limit, ownerConfirmed: ask })
    } catch (err) {
      if (err instanceof ConsolidateError || err instanceof ChangeJournalError) exit(1, err.message)
      throw err
    }
    if (json) {
      outputJson({ success: true, ...res })
      return
    }
    for (const a of res.applied) {
      outputText(`${a.cluster_id}: merged ${a.retired.join(', ')} -> ${a.merged_id} (change ${a.change_id}; undo: plur consolidate --undo ${a.change_id})`)
    }
    const counts = new Map<string, number>()
    for (const s of res.skipped) counts.set(s.reason, (counts.get(s.reason) ?? 0) + 1)
    if (res.applied.length === 0) outputText('Nothing was merged.')
    if (counts.size > 0) outputText(`Skipped: ${[...counts.entries()].map(([r, n]) => `${n} ${r.replace(/_/g, ' ')}`).join(', ')}.`)
    return
  }

  // --plan / --nightly
  const outPath = resolve(out ?? join(plur.getStorageRoot(), 'consolidate-plan.json'))
  const model = noModel ? undefined : resolveLlmOrExit(llm)
  if (!model && !noModel) {
    exit(1, missingLlmMessage('plur consolidate --plan', { extra: '  or --no-model to plan without one (every cluster stays pending and nothing can be applied until it is decided).' }))
  }
  let resumeFrom: ConsolidationPlan | undefined
  if (!fresh && existsSync(outPath)) {
    const prior = readPlan(outPath)
    if (!prior.progress?.complete && prior.clusters.some(c => c.decision === 'pending')) resumeFrom = prior
  }
  const result = await consolidatePlan(plur, {
    llm: model?.llm,
    nightly,
    sampleSize: sample,
    batchSize,
    resumeFrom,
    onProgress: p => emitPlan(p, outPath, plur.storageRoot),
  })
  emitPlan(result, outPath, plur.storageRoot)
  const merge = result.clusters.filter(c => c.decision === 'merge')
  const summary = {
    plan_file: outPath,
    plan_id: result.plan_id,
    resumed: !!resumeFrom,
    mode: result.mode,
    seed: result.seed,
    model: model?.via ?? null,
    clusters: result.clusters.length,
    merge: merge.length,
    split: result.clusters.filter(c => c.decision === 'split').length,
    pending: result.progress.pending,
    needs_approval: merge.filter(c => c.requires_owner_approval && !approvalCovers(c, c.merged_statement ?? '')).length,
    complete: result.progress.complete,
    ...(result.progress.last_error ? { last_error: result.progress.last_error } : {}),
    stats: result.stats,
  }
  if (json) {
    outputJson(summary)
    return
  }
  outputText(`Plan ${result.plan_id}${resumeFrom ? ' (resumed)' : ''} -> ${outPath}`)
  outputText(`  ${result.stats.eligible} engrams considered, ${result.stats.candidate_pairs} candidate pairs, ${result.clusters.length} cluster(s)`
    + (result.stats.mixed_polarity ? `, ${result.stats.mixed_polarity} left out for mixing a prohibition with a directive` : ''))
  outputText(`  merge ${summary.merge} · split ${summary.split} · pending ${summary.pending}`
    + (summary.needs_approval ? ` · ${summary.needs_approval} need "approved": true (pinned, locked or prohibition)` : ''))
  if (result.progress.last_error) outputText(`  The model stopped answering (${result.progress.last_error}); run the same command again to resume.`)
  if (summary.merge > 0) outputText(`  Review the file, then: plur consolidate --apply ${outPath} --limit 1 --yes`)
}
