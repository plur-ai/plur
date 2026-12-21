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

const MAX_AUDIT_ENTRIES = 500
const MAX_AUDIT_ENTRY_CHARS = 8192

const textField = (v: unknown): string => (typeof v === 'string' ? v : '')

function normalizeProvidedEntry(item: unknown, i: number): MemoryEntry {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error(`plur-tensions: entries[${i}] must be an object`)
  }
  const r = item as Record<string, unknown>
  const body = textField(r.body)
  const description = textField(r.description)
  if (body.length > MAX_AUDIT_ENTRY_CHARS || description.length > MAX_AUDIT_ENTRY_CHARS) {
    throw new Error(`plur-tensions: entries[${i}] exceeds ${MAX_AUDIT_ENTRY_CHARS} characters`)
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
  if (!Array.isArray(raw)) throw new Error('plur-tensions: "entries" must be an array of memory entries')
  if (raw.length > MAX_AUDIT_ENTRIES) {
    throw new Error(`plur-tensions: at most ${MAX_AUDIT_ENTRIES} entries allowed per operation (got ${raw.length})`)
  }
  return raw.map(normalizeProvidedEntry)
}

async function runAuditOperation(args: Record<string, unknown>, ctx: JobContext): Promise<AuditReport> {
  if (ctx.remoteOnly) {
    throw new Error('plur-tensions: local harness audit is disabled in remote-only folders')
  }
  if (args.cwd !== undefined) {
    throw new Error('plur-tensions: arbitrary "cwd" path is not allowed via extension operations; omit "cwd" to audit the workspace root or pass explicit "entries"')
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
        if (typeof ctx.memory.canNoteContradiction === 'function') {
          return ctx.memory.canNoteContradiction(matchedId)
        }
        const row = await ctx.memory.getById(matchedId)
        if (!row || row.status !== 'active') return false
        const meta = row as unknown as Record<string, unknown>
        return !row.pack && !meta._pack && !meta._storeScope && !meta._fromRemoteStore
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
  needsLocalRecords: true,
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

export default plurTensionsExtension
