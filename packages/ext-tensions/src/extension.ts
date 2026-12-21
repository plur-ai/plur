import {
  scanForTensions,
  type ExtensionOperationDefinition,
  type JobContext,
  type PlurExtension,
} from '@plur-ai/core'
import {
  auditEntries,
  loadAllHarnessMemories,
  loadClaudeCodeMemory,
  loadClawMemory,
  loadCursorMemory,
  loadHermesMemory,
  type AuditReport,
  type AuditSource,
  type MemoryEntry,
} from './audit.js'
import { applyReconciliation, planReconciliation } from './reconcile.js'

const VERSION = '0.26.0'

function optString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key]
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function optNumber(args: Record<string, unknown>, key: string, fallback: number): number {
  const v = args[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function loadEntriesForSource(source: AuditSource, cwd?: string): { entries: MemoryEntry[]; harnesses?: Record<string, number> } {
  switch (source) {
    case 'claude-code': return { entries: loadClaudeCodeMemory() }
    case 'hermes': return { entries: loadHermesMemory() }
    case 'cursor': return { entries: loadCursorMemory(cwd) }
    case 'claw': return { entries: loadClawMemory() }
    case 'all': return loadAllHarnessMemories({ cwd })
  }
}

async function runTensionScan(args: Record<string, unknown>, ctx: JobContext): Promise<Record<string, unknown>> {
  const scope = optString(args, 'scope')
  const domain = optString(args, 'domain')
  const limit = Math.min(200, Math.max(2, optNumber(args, 'limit', 200)))
  const engrams = (await ctx.memory.list({ scope, domain, limit })).filter(e => e.status === 'active')
  const result = await scanForTensions(engrams, prompt => ctx.llm(prompt))
  for (const t of result.tensions) {
    await ctx.memory.noteContradiction(t.id_a, t.id_b, t.reason)
  }
  return {
    scanned: engrams.length,
    pairs_checked: result.pairs_checked,
    new_tensions: result.new_tensions,
    tensions: result.tensions,
    skipped: result.skipped,
  }
}

async function runAuditOperation(args: Record<string, unknown>, ctx: JobContext): Promise<AuditReport> {
  if (args.cwd !== undefined) {
    throw new Error('plur-tensions: arbitrary "cwd" path is not allowed via extension operations; omit "cwd" to audit the workspace root or pass explicit "entries"')
  }
  const rawSource = optString(args, 'source') ?? 'all'
  const source = (['claude-code', 'hermes', 'cursor', 'claw', 'all'].includes(rawSource) ? rawSource : 'all') as AuditSource
  const limit = Math.min(20, Math.max(1, optNumber(args, 'limit', 5)))
  const provided = Array.isArray(args.entries) ? (args.entries as MemoryEntry[]) : null
  const loaded = provided ? { entries: provided } : loadEntriesForSource(source)
  return auditEntries(
    { recall: (query, lim) => ctx.memory.recall(query, { limit: lim }) },
    source,
    loaded.entries,
    { limit, harnesses: loaded.harnesses },
  )
}

async function runReconcileOperation(args: Record<string, unknown>, ctx: JobContext): Promise<Record<string, unknown>> {
  const report = await runAuditOperation(args, ctx)
  const scope = optString(args, 'scope') ?? 'global'
  const domain = optString(args, 'domain')
  const apply = args.apply === true
  const plan = planReconciliation(report, { scope, dryRun: !apply })
  if (!apply) return { report, plan }
  const result = await applyReconciliation(
    {
      learnDraft: (statement, opts) => ctx.memory.learn(statement, opts),
      noteContradiction: (a, b, reason) => ctx.memory.noteContradiction(a, b, reason),
      canNoteContradiction: async (matchedId) => {
        const row = await ctx.memory.getById(matchedId)
        if (!row || row.status !== 'active') return false
        const meta = row as unknown as Record<string, unknown>
        return !row.pack && !meta._pack && !meta._remote && !meta._store
      },
    },
    plan,
    { domain },
  )
  return { report, plan, result }
}

const scanOp: ExtensionOperationDefinition = {
  description: 'Scan active memories for contradictions and queue them for review',
  timeout_ms: 120_000,
  run: runTensionScan,
}

const auditOp: ExtensionOperationDefinition = {
  description: 'Audit Claude Code, Hermes, and Cursor working memories against PLUR engrams',
  run: async (args, ctx) => ({ ...(await runAuditOperation(args, ctx)) }),
}

const reconcileOp: ExtensionOperationDefinition = {
  description: 'Plan or apply consistency reconciliation between harness working memory and PLUR',
  run: runReconcileOperation,
}

/** First-party PLUR extension for contradiction scanning and multi-harness memory reconciliation. */
export const plurTensionsExtension: PlurExtension = {
  apiVersion: 1,
  name: 'plur-tensions',
  version: VERSION,
  operations: {
    scan: scanOp,
    audit: auditOp,
    reconcile: reconcileOp,
  },
  jobs: [
    {
      name: 'scan-tensions',
      schedule: '0 4 * * *',
      timeout_ms: 180_000,
      run: ctx => runTensionScan({}, ctx),
    },
    {
      name: 'audit-harnesses',
      schedule: '0 5 * * 0',
      timeout_ms: 60_000,
      run: async ctx => ({ ...(await runAuditOperation({ source: 'all' }, ctx)) }),
    },
  ],
  checks: [
    {
      name: 'harness-consistency',
      async run() {
        const { entries, harnesses } = loadAllHarnessMemories()
        const parts = Object.entries(harnesses).map(([k, v]) => `${k}=${v}`).join(', ')
        return {
          status: 'ok',
          detail: `${entries.length} harness memory entries detected (${parts})`,
        }
      },
    },
  ],
}

export default plurTensionsExtension
