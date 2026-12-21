import type { AuditFinding, AuditReport } from './audit.js'

export type ReconciliationActionKind = 'promote_draft' | 'record_tension' | 'prune_harness' | 'verify_live'

export interface ReconciliationAction {
  kind: ReconciliationActionKind
  source: string
  filepath: string
  topic: string
  statement?: string
  truncated?: boolean
  matched_engram_id?: string
  reason: string
}

export interface ReconciliationPlan {
  source: string
  scanned: number
  scope: string
  dry_run: boolean
  actions: ReconciliationAction[]
  summary: Record<ReconciliationActionKind, number>
}

export interface ReconciliationApplyResult {
  applied: Array<{
    kind: 'promote_draft' | 'record_tension'
    engram_id?: string
    matched_engram_id?: string
    source: string
    filepath: string
    warning?: string
  }>
  advisory: ReconciliationAction[]
  skipped: Array<{ action: ReconciliationAction; reason: string }>
}

export interface ReconcileApplyTarget {
  learnDraft(statement: string, opts: { scope: string; domain?: string; source: string; rationale: string }): Promise<{ id: string }>
  noteContradiction(a: string, b: string, reason: string): Promise<void>
  /** Optional pre-flight check run before learnDraft so pack/remote targets do not leave orphan drafts. */
  canNoteContradiction?: (matchedId: string) => Promise<boolean>
}

const MAX_CANDIDATE_STATEMENT_CHARS = 1200

function candidateStatement(finding: AuditFinding): { statement: string; truncated: boolean } {
  const desc = finding.entry.description.trim()
  const body = finding.entry.body.replace(/\s+/g, ' ').trim()
  let raw: string
  if (desc && body) {
    const descNorm = desc.toLowerCase()
    const bodyNorm = body.toLowerCase()
    if (bodyNorm.includes(descNorm)) raw = body
    else if (descNorm.includes(bodyNorm)) raw = desc
    else raw = `${desc} — ${body}`
  } else {
    raw = body || desc || finding.entry.topic
  }
  const trimmed = raw.trim()
  if (trimmed.length > MAX_CANDIDATE_STATEMENT_CHARS) {
    return { statement: trimmed.slice(0, MAX_CANDIDATE_STATEMENT_CHARS).trim(), truncated: true }
  }
  return { statement: trimmed, truncated: false }
}

function actionForFinding(finding: AuditFinding): ReconciliationAction | null {
  const base = {
    source: finding.entry.source,
    filepath: finding.entry.filepath,
    topic: finding.entry.topic || finding.entry.description.slice(0, 60),
  }
  if (finding.classification === 'conflict') {
    const matched = finding.matchedEngrams[0]
    const candidate = candidateStatement(finding)
    return {
      ...base,
      kind: 'record_tension',
      statement: candidate.statement,
      ...(candidate.truncated ? { truncated: true } : {}),
      matched_engram_id: matched?.id,
      reason: finding.reason,
    }
  }
  if (finding.classification === 'duplicate') {
    return {
      ...base,
      kind: 'prune_harness',
      matched_engram_id: finding.matchedEngrams[0]?.id,
      reason: 'Covered by PLUR engram — remove or trim duplicate harness note',
    }
  }
  if (finding.classification === 'snapshot') {
    return { ...base, kind: 'verify_live', reason: finding.reason }
  }
  if (finding.matchedEngrams.length === 0) {
    const candidate = candidateStatement(finding)
    return {
      ...base,
      kind: 'promote_draft',
      statement: candidate.statement,
      ...(candidate.truncated ? { truncated: true } : {}),
      reason: finding.classification === 'orphan'
        ? 'Unmatched older harness note — stage as PLUR draft for owner review'
        : 'Unique harness rule without PLUR coverage — stage as PLUR draft',
    }
  }
  return null
}

export function planReconciliation(
  report: AuditReport,
  options: { scope?: string; dryRun?: boolean } = {},
): ReconciliationPlan {
  const actions: ReconciliationAction[] = []
  const summary: Record<ReconciliationActionKind, number> = {
    promote_draft: 0,
    record_tension: 0,
    prune_harness: 0,
    verify_live: 0,
  }
  for (const finding of report.findings) {
    const action = actionForFinding(finding)
    if (!action) continue
    actions.push(action)
    summary[action.kind] += 1
  }
  return {
    source: report.source,
    scanned: report.scanned,
    scope: options.scope ?? 'global',
    dry_run: options.dryRun ?? true,
    actions,
    summary,
  }
}

export async function applyReconciliation(
  target: ReconcileApplyTarget,
  plan: ReconciliationPlan,
  options: { domain?: string } = {},
): Promise<ReconciliationApplyResult> {
  const applied: ReconciliationApplyResult['applied'] = []
  const advisory: ReconciliationAction[] = []
  const skipped: ReconciliationApplyResult['skipped'] = []

  for (const action of plan.actions) {
    if (action.kind === 'prune_harness' || action.kind === 'verify_live') {
      advisory.push(action)
      continue
    }
    const statement = action.statement?.trim()
    if (!statement) {
      skipped.push({ action, reason: 'empty candidate statement' })
      continue
    }
    if (action.kind === 'record_tension' && action.matched_engram_id && target.canNoteContradiction) {
      try {
        const linkable = await target.canNoteContradiction(action.matched_engram_id)
        if (!linkable) {
          skipped.push({ action, reason: `matched engram ${action.matched_engram_id} cannot be linked in a local tension (pack or non-local memory)` })
          continue
        }
      } catch (err) {
        skipped.push({ action, reason: (err as Error).message })
        continue
      }
    }
    try {
      const saved = await target.learnDraft(statement, {
        scope: plan.scope,
        domain: options.domain,
        source: `audit:${action.source}`,
        rationale: `Reconciled from harness memory (${action.filepath}): ${action.reason}`,
      })
      let warning: string | undefined
      if (action.kind === 'record_tension' && action.matched_engram_id) {
        if (saved.id === action.matched_engram_id) {
          warning = `deduplicated onto matched engram ${saved.id}; skipped self-contradiction`
        } else {
          try {
            await target.noteContradiction(saved.id, action.matched_engram_id, action.reason)
          } catch (err) {
            warning = `draft ${saved.id} saved, but tension could not be recorded: ${(err as Error).message}`
          }
        }
      }
      applied.push({
        kind: action.kind,
        engram_id: saved.id,
        matched_engram_id: action.matched_engram_id,
        source: action.source,
        filepath: action.filepath,
        ...(warning ? { warning } : {}),
      })
    } catch (err) {
      skipped.push({ action, reason: (err as Error).message })
    }
  }
  return { applied, advisory, skipped }
}
