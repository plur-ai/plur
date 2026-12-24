import type {
  ExtensionOperationDefinition,
  JobContext,
  PlurExtension,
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
import { applyReconciliation, planReconciliation, type ReconciliationPlan } from './reconcile.js'
import {
  APPLIED_BUDGET_BYTES, APPLIED_ENTRY_RESERVE_BYTES, appliedBytes, auditAnswer, MAX_REPORTED_ID_CHARS, reconcileAnswer,
} from './answer.js'
import { VERSION } from './version.js'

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

const MAX_AUDIT_ENTRIES = 500

/** Time limits of the operations and the job (#2087); the runner caps operations at 5 minutes. */
const AUDIT_TIMEOUT_MS = 180_000
const RECONCILE_TIMEOUT_MS = 300_000
const JOB_TIMEOUT_MS = 300_000
/** Scanning stops when less than this is left, so the answer is still returned. */
const SCAN_MARGIN_MS = 5_000
/** With `apply`, scanning stops earlier to leave time for the writes. */
const APPLY_RESERVE_MS = 60_000
/**
 * Writes stop when less than this is left, or less than twice the slowest write so far.
 * One save may spend 5 s in beforeWrite hooks (core's HOOK_TOTALS.writeMs), and a
 * tension write also checks and links the matched engram, so this covers one such write with headroom.
 */
const WRITE_MARGIN_MS = 15_000

/** The stop rule for apply writes: time left against the slowest write so far, and the size of the report. */
function writeStopper(ctx: JobContext): (applied: Parameters<typeof appliedBytes>[0]) => string | undefined {
  let before: number | undefined
  let slowest = 0
  return (applied) => {
    const left = remainingMs(ctx)
    if (before !== undefined) slowest = Math.max(slowest, before - left)
    before = left
    if (left < Math.max(WRITE_MARGIN_MS, 2 * slowest)) return 'stopped near the time limit; run reconcile again for the rest'
    if (appliedBytes(applied) + APPLIED_ENTRY_RESERVE_BYTES > APPLIED_BUDGET_BYTES) {
      return 'stopped so the list of written drafts fits in the answer; run reconcile again for the rest'
    }
    return undefined
  }
}

/** Conflicts are applied before drafts, so a stop leaves drafts undone rather than tensions. */
function tensionsFirst(plan: ReconciliationPlan): ReconciliationPlan {
  return {
    ...plan,
    actions: [...plan.actions.filter(a => a.kind === 'record_tension'), ...plan.actions.filter(a => a.kind !== 'record_tension')],
  }
}

const remainingMs = (ctx: JobContext): number => ctx.deadline?.remainingMs() ?? Number.POSITIVE_INFINITY
const MAX_AUDIT_ENTRY_CHARS = 8192

const textField = (v: unknown): string => (typeof v === 'string' ? v : '')

function normalizeProvidedEntry(item: unknown, i: number): MemoryEntry {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error(`plur-harness-audit: entries[${i}] must be an object`)
  }
  const r = item as Record<string, unknown>
  const body = textField(r.body)
  const description = textField(r.description)
  if (body.length > MAX_AUDIT_ENTRY_CHARS || description.length > MAX_AUDIT_ENTRY_CHARS) {
    throw new Error(`plur-harness-audit: entries[${i}] exceeds ${MAX_AUDIT_ENTRY_CHARS} characters`)
  }
  return {
    source: textField(r.source) || 'inline',
    topic: textField(r.topic),
    description,
    body,
    filepath: textField(r.filepath),
    ageDays: typeof r.ageDays === 'number' && Number.isFinite(r.ageDays) ? r.ageDays : 0,
  }
}

function validateProvidedEntries(raw: unknown): MemoryEntry[] | null {
  if (raw === undefined) return null
  if (!Array.isArray(raw)) throw new Error('plur-harness-audit: "entries" must be an array of memory entries')
  if (raw.length > MAX_AUDIT_ENTRIES) {
    throw new Error(`plur-harness-audit: at most ${MAX_AUDIT_ENTRIES} entries allowed per operation (got ${raw.length})`)
  }
  return raw.map(normalizeProvidedEntry)
}

async function runAuditOperation(args: Record<string, unknown>, ctx: JobContext, marginMs = SCAN_MARGIN_MS): Promise<AuditReport> {
  if (ctx.remoteOnly) {
    throw new Error('plur-harness-audit: local harness audit is disabled in remote-only folders')
  }
  if (args.cwd !== undefined) {
    throw new Error('plur-harness-audit: arbitrary "cwd" path is not allowed via extension operations; omit "cwd" to audit the workspace root or pass explicit "entries"')
  }
  const rawSource = optString(args, 'source') ?? 'all'
  const source = (['claude-code', 'hermes', 'cursor', 'claw', 'all'].includes(rawSource) ? rawSource : 'all') as AuditSource
  const limit = Math.min(20, Math.max(1, optNumber(args, 'limit', 5)))
  const provided = validateProvidedEntries(args.entries)
  const loaded = provided ? { entries: provided } : loadEntriesForSource(source)
  return auditEntries(
    { recall: (query, lim) => ctx.memory.recall(query, { limit: lim }) },
    source,
    loaded.entries,
    { limit, harnesses: loaded.harnesses, shouldStop: () => remainingMs(ctx) < marginMs },
  )
}

async function runReconcileOperation(args: Record<string, unknown>, ctx: JobContext): Promise<Record<string, unknown>> {
  const apply = args.apply === true
  const report = await runAuditOperation(args, ctx, apply ? APPLY_RESERVE_MS : SCAN_MARGIN_MS)
  const scope = optString(args, 'scope') ?? 'global'
  const domain = optString(args, 'domain')
  const plan = planReconciliation(report, { scope, dryRun: !apply })
  if (!apply) return { ...reconcileAnswer(report, plan) }
  const result = await applyReconciliation(
    {
      learnDraft: (statement, opts) => ctx.memory.learn(statement, opts),
      noteContradiction: (a, b, reason) => ctx.memory.noteContradiction(a, b, reason),
      canNoteContradiction: async (matchedId) => {
        if (typeof ctx.memory.canNoteContradiction === 'function') {
          return ctx.memory.canNoteContradiction(matchedId)
        }
        const row = await ctx.memory.getById(matchedId)
        if (!row || row.status !== 'active') return false
        const meta = row as unknown as Record<string, unknown>
        return !row.pack && !meta._pack && !meta._storeScope && !meta._fromRemoteStore
      },
    },
    tensionsFirst(plan),
    {
      domain,
      // Writes stop before their report would not fit in the answer, or near the time limit.
      shouldStop: writeStopper(ctx),
      skipAction: (action) => (action.matched_engram_id && action.matched_engram_id.length > MAX_REPORTED_ID_CHARS
        ? `matched engram id is too long to report (over ${MAX_REPORTED_ID_CHARS} characters)`
        : undefined),
    },
  )
  return { ...reconcileAnswer(report, plan, result) }
}

const auditOp: ExtensionOperationDefinition = {
  description: 'Audit Claude Code, Hermes, and Cursor working memories against PLUR engrams',
  timeout_ms: AUDIT_TIMEOUT_MS,
  run: async (args, ctx) => ({ ...auditAnswer(await runAuditOperation(args, ctx)) }),
}

const reconcileOp: ExtensionOperationDefinition = {
  description: 'Plan or apply consistency reconciliation between harness working memory and PLUR',
  timeout_ms: RECONCILE_TIMEOUT_MS,
  run: runReconcileOperation,
}

/** First-party PLUR extension for multi-harness working-memory auditing and consistency reconciliation. */
export const plurHarnessAuditExtension: PlurExtension = {
  apiVersion: 1,
  name: 'plur-harness-audit',
  version: VERSION,
  needsLocalRecords: true,
  operations: {
    audit: auditOp,
    reconcile: reconcileOp,
  },
  jobs: [
    {
      name: 'audit-harnesses',
      schedule: '0 5 * * 0',
      timeout_ms: JOB_TIMEOUT_MS,
      run: async ctx => ({ ...auditAnswer(await runAuditOperation({ source: 'all' }, ctx)) }),
    },
  ],
  checks: [
    {
      name: 'harness-consistency',
      async run(ctx) {
        if (ctx.remoteOnly) {
          return { status: 'ok', detail: 'skipped in remote-only folder' }
        }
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

export default plurHarnessAuditExtension
