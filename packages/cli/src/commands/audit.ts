import { readFileSync } from 'node:fs'
import { scanForInversions } from '@plur-ai/core'
import {
  applyReconciliation,
  auditEntries,
  extractEntities,
  hermesMemoriesDir,
  loadAllHarnessMemories,
  loadClaudeCodeMemory,
  loadClawMemory,
  loadCursorMemory,
  loadHermesMemory,
  planReconciliation,
  type AuditFinding,
  type AuditReport,
  type MemoryEntry,
  type ReconciliationApplyResult,
  type ReconciliationPlan,
} from '@plur-ai/ext-harness-audit'
import { createPlur, type GlobalFlags } from '../plur.js'
import { remoteOnlyCommandRefusal } from '../lib/folder-gate.js'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'
import { shouldOutputJson, outputJson, outputText, outputInfo, exit } from '../output.js'

export { extractEntities }

export const FLAG_SPEC = {
  source: { flag: '--source', kind: 'string' },
  limit: { flag: '--limit', kind: 'string' },
  fromJson: { flag: '--from-json', kind: 'string' },
  scope: { flag: '--scope', kind: 'string' },
  domain: { flag: '--domain', kind: 'string' },
  reconcile: { flag: '--reconcile', kind: 'boolean' },
  apply: { flag: '--apply', kind: 'boolean' },
} as const satisfies FlagSpec

function printText(report: AuditReport, flags?: GlobalFlags): void {
  // --quiet suppresses the banner and next-step hints; the findings are the
  // primary output and always print.
  outputInfo(`plur audit — content-layer health for ${report.source}`, flags)
  outputInfo('', flags)
  outputText(`Scanned: ${report.scanned} entries`)
  if (report.harnesses) {
    const parts = Object.entries(report.harnesses).map(([k, v]) => `${k}: ${v}`).join(', ')
    outputText(`Harnesses: ${parts}`)
  }
  for (const [k, v] of Object.entries(report.counts)) {
    outputText(`  ${k}: ${v}`)
  }
  outputText('')
  const order: AuditFinding['classification'][] = ['conflict', 'duplicate', 'snapshot', 'orphan', 'durable']
  for (const cls of order) {
    const items = report.findings.filter(f => f.classification === cls)
    if (items.length === 0) continue
    outputText(`── ${cls.toUpperCase()} (${items.length}) ──`)
    for (const f of items) {
      outputText(`• ${f.entry.topic || f.entry.description.slice(0, 80)}  (${f.entry.filepath.split('/').slice(-2).join('/')})`)
      outputText(`    ${f.reason}`)
      for (const m of f.matchedEngrams.slice(0, 2)) {
        outputText(`    ↳ [${m.id}] ${m.statement.slice(0, 120)}${m.statement.length > 120 ? '…' : ''}`)
      }
    }
    outputText('')
  }
  outputInfo('Next steps:', flags)
  outputInfo('  CONFLICT  → resolve (which is true now?), update or retire engram, fix auto-memory', flags)
  outputInfo('  DUPLICATE → delete auto-memory file (engram covers it)', flags)
  outputInfo('  SNAPSHOT  → verify against live source (git/gh/package.json), retire if stale', flags)
  outputInfo('  ORPHAN    → confirm still relevant, migrate durable rules to engram', flags)
  outputInfo('  DURABLE   → leave alone (active project state OR unique to auto-memory)', flags)
  outputInfo('  RECONCILE → run with --reconcile (dry run) or --reconcile --apply to stage drafts & queue conflicts', flags)
}

function printReconciliation(plan: ReconciliationPlan, applied?: ReconciliationApplyResult, flags?: GlobalFlags): void {
  outputText('')
  outputInfo(plan.dry_run ? 'Reconciliation plan (dry run — pass --apply to write drafts and queue conflicts):' : 'Reconciliation applied:', flags)
  outputText(`  promote_draft: ${plan.summary.promote_draft}, record_tension: ${plan.summary.record_tension}, prune_harness: ${plan.summary.prune_harness}, verify_live: ${plan.summary.verify_live}`)
  for (const action of plan.actions) {
    const target = action.matched_engram_id ? ` [vs ${action.matched_engram_id}]` : ''
    outputText(`  [${action.kind}] ${action.topic || action.source}${target} — ${action.reason}`)
  }
  if (applied) {
    outputText(`Applied: ${applied.applied.length}, advisory: ${applied.advisory.length}, skipped: ${applied.skipped.length}`)
  }
}

async function runEngramInversionScan(flags: GlobalFlags, scope?: string, domain?: string): Promise<void> {
  const plur = createPlur(flags, { readonly: true })
  const engrams = await plur.list({ scope, domain, include_replaced: true })
  const suspects = scanForInversions(engrams.map(e => ({ id: e.id, statement: e.statement })))

  if (shouldOutputJson(flags)) {
    outputJson({
      source: 'engrams',
      scanned: engrams.length,
      suspects,
      heuristic: true,
      note: 'Heuristic pattern-matching on surviving text, not proof of inversion — every result needs a human look. See scanForInversions() docs.',
    })
    return
  }

  outputInfo('plur audit --source engrams — negation-inversion truncation scan (heuristic, read-only)', flags)
  outputInfo('', flags)
  outputText(`Scanned: ${engrams.length} active engram(s)`)
  outputText(`Suspects: ${suspects.length}`)
  outputText('')
  if (suspects.length === 0) {
    outputText('No suspects found. This is a heuristic scan — absence of a finding is not proof the store is clean.')
    return
  }
  for (const s of suspects) {
    outputText(`── [${s.id}] (${s.shapes.join(', ')}) ──`)
    outputText(`  "${s.statement}"`)
    outputText(`  ${s.reason}`)
    outputText('')
  }
  outputInfo('Every suspect above is a heuristic guess, not a verdict — review each by hand.', flags)
  outputInfo('Nothing is rewritten automatically: a truncated fragment cannot be reliably reconstructed.', flags)
  outputInfo('For each: fix the statement (plur_learn a corrected replacement + retire this one), or confirm it is a false positive and move on.', flags)
}

function loadEntriesFromFile(fromJson: string): { entries: MemoryEntry[]; source: string } {
  const raw = readFileSync(fromJson, 'utf8')
  const data = JSON.parse(raw)
  const entries = Array.isArray(data) ? data : data.entries
  if (!Array.isArray(entries)) throw new Error('JSON must be an array of MemoryEntry or {"entries": [...]}')
  return { entries, source: (entries[0]?.source?.split(':')[0]) ?? 'external' }
}

function loadEntriesForCli(source: string): { entries: MemoryEntry[]; harnesses?: Record<string, number> } | null {
  switch (source) {
    case 'claude-code': return { entries: loadClaudeCodeMemory() }
    case 'claw': return { entries: loadClawMemory() }
    case 'hermes': return { entries: loadHermesMemory() }
    case 'cursor': return { entries: loadCursorMemory() }
    case 'all': return loadAllHarnessMemories()
    default: return null
  }
}

function reportEmptySource(source: string, fromJson: string | undefined): void {
  if (source === 'hermes' && !fromJson) {
    outputText(`No Hermes memory found in ${hermesMemoriesDir()}. Set HERMES_HOME if Hermes lives elsewhere.`)
  } else if (source === 'claw' && !fromJson) {
    outputText(`Adapter for "${source}" is a stub. Either implement loadClawMemory() in @plur-ai/ext-harness-audit, or use --from-json <path> with output from that runtime's audit_adapter.`)
  } else {
    outputText('No memory entries found.')
  }
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  // An audit reads editor memory from every project and sends it as recall
  // queries, so it is refused in a remote-only folder.
  const refused = remoteOnlyCommandRefusal(flags, 'An audit reads other projects\' memory and sends it to the team server as queries')
  if (refused) exit(1, refused)
  const parsed = parseFlags(args, FLAG_SPEC)
  if (parsed.error) exit(1, parsed.error)
  let source = parsed.values.source ?? 'claude-code'
  const limit = parsed.values.limit !== undefined ? parseInt(parsed.values.limit, 10) : 5
  const fromJson = parsed.values.fromJson
  const scope = parsed.values.scope
  const domain = parsed.values.domain
  const reconcile = Boolean(parsed.values.reconcile || parsed.values.apply)
  const apply = Boolean(parsed.values.apply)

  if (source === 'engrams') {
    await runEngramInversionScan(flags, scope, domain)
    return
  }

  let loaded: { entries: MemoryEntry[]; harnesses?: Record<string, number> }
  if (fromJson) {
    try {
      const fromFile = loadEntriesFromFile(fromJson)
      source = fromFile.source
      loaded = { entries: fromFile.entries }
    } catch (err) {
      exit(1, `--from-json: ${(err as Error).message}`); return
    }
  } else {
    const bySource = loadEntriesForCli(source)
    if (!bySource) {
      exit(1, `Unknown --source: ${source}. Use claude-code | claw | hermes | cursor | all | engrams, or --from-json <path>.`)
      return
    }
    loaded = bySource
  }

  if (loaded.entries.length === 0) {
    reportEmptySource(source, fromJson)
    return
  }

  const plur = createPlur(flags)
  const report = await auditEntries(
    { recall: (query, lim) => plur.recallHybrid(query, { limit: lim, trigger: 'cli' }) },
    source,
    loaded.entries,
    { limit, harnesses: loaded.harnesses },
  )

  if (!reconcile) {
    if (shouldOutputJson(flags)) outputJson(report)
    else printText(report, flags)
    return
  }

  const plan = planReconciliation(report, { scope: scope ?? 'global', dryRun: !apply })
  let reconciliationResult: ReconciliationApplyResult | undefined
  if (apply) {
    reconciliationResult = await applyReconciliation(
      {
        learnDraft: (statement, opts) => plur.learn(statement, {
          commitment: 'draft',
          scope: opts.scope,
          domain: opts.domain,
          source: opts.source,
          rationale: opts.rationale,
        }),
        noteContradiction: async (a, b, reason) => {
          if (a === b) return
          const ea = await plur.getById(a)
          const eb = await plur.getById(b)
          await plur.recordTensions([{
            id_a: a,
            id_b: b,
            statement_a: ea?.statement ?? a,
            statement_b: eb?.statement ?? b,
            confidence: 0.75,
            reason,
          }])
        },
      },
      plan,
      { domain },
    )
  }

  if (shouldOutputJson(flags)) {
    outputJson({ ...report, reconciliation: plan, ...(reconciliationResult ? { reconciliation_result: reconciliationResult } : {}) })
    return
  }
  printText(report, flags)
  printReconciliation(plan, reconciliationResult, flags)
}
