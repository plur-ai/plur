/**
 * The compact answers of the `audit` and `reconcile` operations and the
 * `audit-harnesses` job (#2087).
 *
 * The runner turns away an answer over 64 KB, so these answers carry summaries
 * (topic, source, path, classification, ids, reason) instead of note bodies,
 * and each list is filled until a byte budget is used up. Totals are exact;
 * `*_omitted` says how many items a list left out. Full findings with bodies
 * come from `plur audit --json`, which runs the library locally, or from the
 * file at each summary's `filepath`.
 */
import type { AuditClassification, AuditFinding, AuditReport } from './audit.js'
import type {
  ReconciliationAction, ReconciliationActionKind, ReconciliationApplyResult, ReconciliationPlan,
} from './reconcile.js'

/** The size an answer is built to, below the runner's 64 KB limit. */
export const ANSWER_BUDGET_BYTES = 60 * 1024
/** The share of the budget the list of applied drafts may take; writes stop before it is passed. */
export const APPLIED_BUDGET_BYTES = 36 * 1024
/** Room kept for the largest applied entry not yet written. */
export const APPLIED_ENTRY_RESERVE_BYTES = 512

const TOPIC_CHARS = 160
const REASON_CHARS = 300
const PATH_CHARS = 400
/** Ids longer than this are cut in summaries; a write whose matched id is longer is skipped. */
export const MAX_REPORTED_ID_CHARS = 120
const ID_CHARS = MAX_REPORTED_ID_CHARS

const FINDING_ORDER: AuditClassification[] = ['conflict', 'duplicate', 'snapshot', 'orphan', 'durable']
const ACTION_ORDER: ReconciliationActionKind[] = ['record_tension', 'promote_draft', 'prune_harness', 'verify_live']

export interface FindingSummary {
  classification: AuditClassification
  source: string
  topic: string
  filepath: string
  matched_ids: string[]
  reason: string
}

export interface AuditAnswer {
  source: string
  scanned: number
  not_scanned?: number
  counts: Record<string, number>
  harnesses?: Record<string, number>
  findings: FindingSummary[]
  findings_total: number
  findings_omitted: number
}

export interface ActionSummary {
  kind: ReconciliationActionKind
  source: string
  topic: string
  filepath: string
  matched_engram_id?: string
  truncated?: boolean
  reason: string
}

export interface PlanAnswer {
  source: string
  scanned: number
  scope: string
  dry_run: boolean
  summary: Record<ReconciliationActionKind, number>
  actions: ActionSummary[]
  actions_total: number
  actions_omitted: number
}

export interface AppliedSummary {
  kind: 'promote_draft' | 'record_tension'
  engram_id: string
  matched_engram_id?: string
}

export interface ApplyAnswer {
  /** Every draft written and tension linked, in full. */
  applied: AppliedSummary[]
  applied_total: number
  warnings: Array<{ engram_id?: string; warning: string }>
  warnings_omitted: number
  advisory: number
  skipped: Array<{ kind: ReconciliationActionKind; topic: string; filepath: string; reason: string }>
  skipped_total: number
  skipped_omitted: number
  not_applied: number
  not_applied_reason?: string
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const clipPath = (s: string): string => (s.length > PATH_CHARS ? `…${s.slice(-(PATH_CHARS - 1))}` : s)
const size = (v: unknown): number => Buffer.byteLength(JSON.stringify(v))

function ordered<T>(items: readonly T[], keyOf: (t: T) => string, order: readonly string[]): T[] {
  const rank = (t: T): number => { const i = order.indexOf(keyOf(t)); return i === -1 ? order.length : i }
  return items.map((t, i) => ({ t, i })).sort((a, b) => rank(a.t) - rank(b.t) || a.i - b.i).map(x => x.t)
}

/** Fill `into` from `items` in order while the budget lasts; returns what is left of the budget and the count left out. */
function fill<T>(items: readonly T[], into: T[], budget: { left: number }): number {
  let i = 0
  for (; i < items.length; i++) {
    const cost = size(items[i]) + 1
    if (cost > budget.left) break
    into.push(items[i])
    budget.left -= cost
  }
  return items.length - i
}

export function summarizeFinding(f: AuditFinding): FindingSummary {
  return {
    classification: f.classification,
    source: clip(f.entry.source, TOPIC_CHARS),
    topic: clip(f.entry.topic || f.entry.description, TOPIC_CHARS),
    filepath: clipPath(f.entry.filepath),
    matched_ids: f.matchedEngrams.map(m => clip(m.id, ID_CHARS)),
    reason: clip(f.reason, REASON_CHARS),
  }
}

export function summarizeAction(a: ReconciliationAction): ActionSummary {
  return {
    kind: a.kind,
    source: clip(a.source, TOPIC_CHARS),
    topic: clip(a.topic, TOPIC_CHARS),
    filepath: clipPath(a.filepath),
    ...(a.matched_engram_id ? { matched_engram_id: clip(a.matched_engram_id, ID_CHARS) } : {}),
    ...(a.truncated ? { truncated: true } : {}),
    reason: clip(a.reason, REASON_CHARS),
  }
}

export function summarizeApplied(a: ReconciliationApplyResult['applied'][number]): AppliedSummary {
  return {
    kind: a.kind,
    engram_id: clip(a.engram_id ?? '', ID_CHARS),
    ...(a.matched_engram_id ? { matched_engram_id: clip(a.matched_engram_id, ID_CHARS) } : {}),
  }
}

/** The bytes the applied list of an answer takes. */
export function appliedBytes(applied: ReconciliationApplyResult['applied']): number {
  return size(applied.map(summarizeApplied))
}

function auditSkeleton(report: AuditReport): AuditAnswer {
  return {
    source: clip(report.source, TOPIC_CHARS),
    scanned: report.scanned,
    ...(report.not_scanned ? { not_scanned: report.not_scanned } : {}),
    counts: report.counts,
    ...(report.harnesses ? { harnesses: report.harnesses } : {}),
    findings: [],
    findings_total: report.findings.length,
    findings_omitted: 0,
  }
}

function planSkeleton(plan: ReconciliationPlan): PlanAnswer {
  return {
    source: clip(plan.source, TOPIC_CHARS),
    scanned: plan.scanned,
    scope: clip(plan.scope, TOPIC_CHARS),
    dry_run: plan.dry_run,
    summary: plan.summary,
    actions: [],
    actions_total: plan.actions.length,
    actions_omitted: 0,
  }
}

function applySkeleton(result: ReconciliationApplyResult): ApplyAnswer {
  return {
    applied: result.applied.map(summarizeApplied),
    applied_total: result.applied.length,
    warnings: [],
    warnings_omitted: 0,
    advisory: result.advisory.length,
    skipped: [],
    skipped_total: result.skipped.length,
    skipped_omitted: 0,
    not_applied: result.not_applied?.count ?? 0,
    ...(result.not_applied ? { not_applied_reason: clip(result.not_applied.reason, REASON_CHARS) } : {}),
  }
}

function fillFindings(answer: AuditAnswer, report: AuditReport, budget: { left: number }): void {
  const items = ordered(report.findings, f => f.classification, FINDING_ORDER).map(summarizeFinding)
  answer.findings_omitted = fill(items, answer.findings, budget)
}

function fillActions(answer: PlanAnswer, plan: ReconciliationPlan, budget: { left: number }): void {
  const items = ordered(plan.actions, a => a.kind, ACTION_ORDER).map(summarizeAction)
  answer.actions_omitted = fill(items, answer.actions, budget)
}

/** The answer of the `audit` operation and the `audit-harnesses` job. */
export function auditAnswer(report: AuditReport): AuditAnswer {
  const answer = auditSkeleton(report)
  const budget = { left: ANSWER_BUDGET_BYTES - size(answer) }
  fillFindings(answer, report, budget)
  return answer
}

/** The answer of the `reconcile` operation: plan actions first, then audit findings, within one budget. */
export function reconcileAnswer(
  report: AuditReport,
  plan: ReconciliationPlan,
  result?: ReconciliationApplyResult,
): { report: AuditAnswer; plan: PlanAnswer; result?: ApplyAnswer } {
  const out: { report: AuditAnswer; plan: PlanAnswer; result?: ApplyAnswer } = {
    report: auditSkeleton(report),
    plan: planSkeleton(plan),
    ...(result ? { result: applySkeleton(result) } : {}),
  }
  const budget = { left: ANSWER_BUDGET_BYTES - size(out) }
  if (result && out.result) {
    const warnings = result.applied
      .filter(a => a.warning)
      .map(a => ({ ...(a.engram_id ? { engram_id: a.engram_id } : {}), warning: clip(a.warning ?? '', REASON_CHARS) }))
    const skipped = result.skipped.map(s => ({
      kind: s.action.kind,
      topic: clip(s.action.topic, TOPIC_CHARS),
      filepath: clipPath(s.action.filepath),
      reason: clip(s.reason, REASON_CHARS),
    }))
    out.result.skipped_omitted = fill(skipped, out.result.skipped, budget)
    out.result.warnings_omitted = fill(warnings, out.result.warnings, budget)
  }
  fillActions(out.plan, plan, budget)
  fillFindings(out.report, report, budget)
  return out
}
