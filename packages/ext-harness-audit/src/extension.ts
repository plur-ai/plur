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

const MAX_AUDIT_ENTRIES = 500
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

async function runAuditOperation(args: Record<string, unknown>, ctx: JobContext): Promise<AuditReport> {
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

const auditOp: ExtensionOperationDefinition = {
  description: 'Audit Claude Code, Hermes, and Cursor working memories against PLUR engrams',
  run: async (args, ctx) => ({ ...(await runAuditOperation(args, ctx)) }),
}

const reconcileOp: ExtensionOperationDefinition = {
  description: 'Plan or apply consistency reconciliation between harness working memory and PLUR',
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

export default plurHarnessAuditExtension
