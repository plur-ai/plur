import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Plur } from '@plur-ai/core'
import { plurHarnessAuditExtension } from '../src/index.js'

// #2087: the audit and reconcile answers (and the weekly job's report) have to
// fit in the runner's 64 KB answer limit whatever the number of harness notes.
const ANSWER_LIMIT = 64 * 1024
const ENV_KEYS = ['HOME', 'HERMES_HOME', 'CURSOR_RULES_DIR'] as const

const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v))

function writeClaudeNotes(home: string, count: number): void {
  const dir = join(home, '.claude', 'projects', '-repo-sample', 'memory')
  mkdirSync(dir, { recursive: true })
  for (let i = 0; i < count; i++) {
    const n = String(i).padStart(4, '0')
    const filler = `Rule ${n} keeps workspace widget${n} configured with the gizmo${n} pipeline settings. `.repeat(40)
    writeFileSync(
      join(dir, `note-${n}.md`),
      `---\nname: note-${n}\ndescription: Workspace widget${n} rule for gizmo${n}\n---\n${filler.slice(0, 2000)}\n`,
    )
  }
}

interface AuditAnswer {
  source: string
  scanned: number
  counts: Record<string, number>
  findings: Array<Record<string, unknown>>
  findings_total: number
  findings_omitted: number
}
interface PlanAnswer {
  dry_run: boolean
  summary: Record<string, number>
  actions: Array<Record<string, unknown>>
  actions_total: number
  actions_omitted: number
}
interface ApplyAnswer {
  applied: Array<{ kind: string; engram_id: string }>
  applied_total: number
  skipped: Array<{ reason: string }>
  skipped_total: number
  not_applied: number
}

describe('ext-harness-audit answer size (#2087)', () => {
  let root: string
  let home: string
  let plurPath: string
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'plur-2087-'))
    home = join(root, 'home')
    plurPath = join(root, 'store')
    mkdirSync(home, { recursive: true })
    mkdirSync(plurPath, { recursive: true })
    writeFileSync(join(plurPath, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    process.env.HOME = home
    process.env.HERMES_HOME = join(home, 'hermes')
    delete process.env.CURSOR_RULES_DIR
  })

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    rmSync(root, { recursive: true, force: true })
  })

  async function openPlur(): Promise<Plur> {
    const plur = new Plur({
      path: plurPath,
      autoDiscover: false,
      extensions: [{
        extension: plurHarnessAuditExtension,
        permissions: ['memory-text', 'write-memories', 'operations', 'local-records'],
      }],
    })
    await plur.ready()
    return plur
  }

  for (const count of [50, 500]) {
    it(`audit and dry-run reconcile over ${count} Claude Code notes stay under 64 KB with exact totals`, async () => {
      writeClaudeNotes(home, count)
      const plur = await openPlur()
      try {
        const audit = await plur.callExtension('plur-harness-audit', 'audit', { source: 'claude-code' }) as AuditAnswer
        expect(bytes(audit)).toBeLessThanOrEqual(ANSWER_LIMIT)
        expect(audit.scanned).toBe(count)
        expect(audit.findings_total).toBe(count)
        expect(Object.values(audit.counts).reduce((a, b) => a + b, 0)).toBe(count)
        expect(audit.findings.length + audit.findings_omitted).toBe(count)
        expect(audit.findings.length).toBeGreaterThan(0)
        for (const f of audit.findings) {
          expect(f).not.toHaveProperty('entry')
          expect(f).toHaveProperty('classification')
          expect(f).toHaveProperty('filepath')
          expect(Array.isArray(f.matched_ids)).toBe(true)
        }

        const rec = await plur.callExtension('plur-harness-audit', 'reconcile', { source: 'claude-code' }) as {
          report: AuditAnswer
          plan: PlanAnswer
        }
        expect(bytes(rec)).toBeLessThanOrEqual(ANSWER_LIMIT)
        expect(rec.report.scanned).toBe(count)
        expect(rec.plan.dry_run).toBe(true)
        expect(rec.plan.summary.promote_draft).toBe(count)
        expect(rec.plan.actions_total).toBe(count)
        expect(rec.plan.actions.length + rec.plan.actions_omitted).toBe(count)
        for (const a of rec.plan.actions) expect(a).not.toHaveProperty('statement')
        expect((await plur.list({ scope: 'global' })).length).toBe(0)
      } finally {
        plur.close()
      }
    }, 300_000)
  }

  it('reconcile with apply over 500 notes reports every draft it wrote and stays under 64 KB', async () => {
    writeClaudeNotes(home, 500)
    const plur = await openPlur()
    try {
      const rec = await plur.callExtension('plur-harness-audit', 'reconcile', { source: 'claude-code', apply: true }) as {
        report: AuditAnswer
        plan: PlanAnswer
        result: ApplyAnswer
      }
      expect(bytes(rec)).toBeLessThanOrEqual(ANSWER_LIMIT)
      const written = (await plur.list({ scope: 'global' })).map(e => e.id).sort()
      const reported = rec.result.applied.map(a => a.engram_id).sort()
      expect(rec.result.applied_total).toBe(rec.result.applied.length)
      expect(new Set(reported)).toEqual(new Set(written))
      expect(written.length).toBeGreaterThan(0)
      expect(rec.result.applied_total + rec.result.skipped_total + rec.result.not_applied).toBe(rec.plan.summary.promote_draft)
    } finally {
      plur.close()
    }
  }, 600_000)

  it('the weekly audit-harnesses job reports within 64 KB over 500 notes', async () => {
    writeClaudeNotes(home, 500)
    const plur = await openPlur()
    try {
      const [job] = await plur.runExtensionJobs({ name: 'plur-harness-audit', job: 'audit-harnesses' })
      expect(job.status).toBe('done')
      const answer = (job as { answer?: AuditAnswer }).answer!
      expect(bytes(answer)).toBeLessThanOrEqual(ANSWER_LIMIT)
      expect(answer.findings_total).toBe(answer.scanned)
      expect(answer.scanned).toBeGreaterThanOrEqual(500)
    } finally {
      plur.close()
    }
  }, 600_000)

  it('stops writing when the time is nearly up and reports exactly the drafts it wrote', async () => {
    const learned: string[] = []
    let remaining = 120_000
    const ctx = {
      home,
      remoteOnly: false,
      deadline: { at: Date.now() + remaining, remainingMs: () => remaining },
      memory: {
        list: async () => [],
        recall: async () => [],
        getById: async () => null,
        learn: async () => {
          const id = `ENG-2026-12-23-${String(learned.length + 1).padStart(3, '0')}`
          learned.push(id)
          if (learned.length === 3) remaining = 1_000
          return { id }
        },
        noteContradiction: async () => {},
        similarity: async () => ({ mode: 'keyword', pairs: [] }),
        now: () => new Date(),
      },
      llm: async () => '',
    } as unknown as Parameters<NonNullable<typeof plurHarnessAuditExtension.operations>['reconcile']['run']>[1]
    const entries = Array.from({ length: 10 }, (_, i) => ({
      source: 'inline', topic: `t${i}`, description: `rule ${i}`, body: `Unique rule number ${i}.`, filepath: `/x/${i}.md`, ageDays: 1,
    }))
    const rec = await plurHarnessAuditExtension.operations!.reconcile.run({ entries, apply: true }, ctx) as { result: ApplyAnswer & { not_applied_reason?: string } }
    expect(learned).toHaveLength(3)
    expect(rec.result.applied.map(a => a.engram_id)).toEqual(learned)
    expect(rec.result.not_applied).toBe(7)
    expect(rec.result.not_applied_reason).toMatch(/time/)
  })

  it('stops writing before the list of written drafts would not fit, and reports exactly what it wrote', async () => {
    const learned: string[] = []
    const linked: string[] = []
    const ctx = {
      home,
      remoteOnly: false,
      deadline: { at: Date.now() + 300_000, remainingMs: () => 300_000 },
      memory: {
        list: async () => [],
        recall: async () => [{
          id: 'ENG-2026-1223-950',
          statement: 'DeployService has been retired and replaced by ReleaseWorker',
          activation: { retrieval_strength: 0.9 },
        }],
        getById: async () => null,
        canNoteContradiction: async () => true,
        learn: async () => {
          const id = `ENG-2026-12-23-${String(learned.length + 1).padStart(4, '0')}`
          learned.push(id)
          return { id }
        },
        noteContradiction: async (a: string) => { linked.push(a) },
        similarity: async () => ({ mode: 'keyword', pairs: [] }),
        now: () => new Date(),
      },
      llm: async () => '',
    } as unknown as Parameters<NonNullable<typeof plurHarnessAuditExtension.operations>['reconcile']['run']>[1]
    const entries = Array.from({ length: 500 }, (_, i) => ({
      source: 'inline',
      topic: `deploy-${i}`,
      description: 'DeployService runs on primary cluster',
      body: `DeployService runs on primary cluster ${i} with automatic rollback.`,
      filepath: `/x/${i}.md`,
      ageDays: 1,
    }))
    const rec = await plurHarnessAuditExtension.operations!.reconcile.run({ entries, apply: true }, ctx) as {
      plan: PlanAnswer
      result: ApplyAnswer & { not_applied_reason?: string }
    }
    expect(bytes(rec)).toBeLessThanOrEqual(ANSWER_LIMIT)
    expect(rec.plan.summary.record_tension).toBe(500)
    expect(learned.length).toBeGreaterThan(0)
    expect(learned.length).toBeLessThan(500)
    expect(rec.result.applied.map(a => a.engram_id)).toEqual(learned)
    expect(linked).toEqual(learned)
    expect(rec.result.applied_total + rec.result.not_applied).toBe(500)
    expect(rec.result.not_applied_reason).toMatch(/fits in the answer/)
  })

  // Review round 1 of #2087.
  type ReconcileCtx = Parameters<NonNullable<typeof plurHarnessAuditExtension.operations>['reconcile']['run']>[1]
  const CONFLICT_ROW = { statement: 'DeployService has been retired and replaced by ReleaseWorker', activation: { retrieval_strength: 0.9 } }
  function reconcileCtx(clock: { remaining: number }, memory: Record<string, unknown>): ReconcileCtx {
    return {
      home,
      remoteOnly: false,
      deadline: { at: Date.now() + clock.remaining, remainingMs: () => clock.remaining },
      memory: {
        list: async () => [],
        recall: async () => [],
        getById: async () => null,
        canNoteContradiction: async () => true,
        learn: async () => ({ id: 'ENG-unused' }),
        noteContradiction: async () => {},
        similarity: async () => ({ mode: 'keyword', pairs: [] }),
        now: () => new Date(),
        ...memory,
      },
      llm: async () => '',
    } as unknown as ReconcileCtx
  }
  const conflictEntry = (i: number) => ({
    source: 'inline', topic: `deploy-${i}`, description: 'DeployService runs on primary cluster',
    body: `DeployService runs on primary cluster ${i} with automatic rollback.`, filepath: `/x/c${i}.md`, ageDays: 1,
  })
  const uniqueEntry = (i: number) => ({
    source: 'inline', topic: `t${i}`, description: `rule ${i}`, body: `Unique rule number ${i}.`, filepath: `/x/u${i}.md`, ageDays: 1,
  })

  it('stops before a slow write could run past the time limit, and reports every id it wrote', async () => {
    // Each tension write takes 20 s of the operation's time (learn 5 s, link 15 s), well past the
    // 5 s a single save's hooks may take, so a fixed small margin would start a write it cannot finish.
    const clock = { remaining: 100_000 }
    const learned: string[] = []
    const rec = await plurHarnessAuditExtension.operations!.reconcile.run(
      { entries: Array.from({ length: 10 }, (_, i) => conflictEntry(i)), apply: true },
      reconcileCtx(clock, {
        recall: async () => [{ id: 'ENG-2026-1223-950', ...CONFLICT_ROW }],
        learn: async () => {
          clock.remaining -= 5_000
          const id = `ENG-2026-12-23-${String(learned.length + 1).padStart(3, '0')}`
          learned.push(id)
          return { id }
        },
        noteContradiction: async () => { clock.remaining -= 15_000 },
      }),
    ) as { result: ApplyAnswer & { not_applied_reason?: string } }
    expect(clock.remaining).toBeGreaterThan(0)
    expect(learned.length).toBeGreaterThan(0)
    expect(rec.result.applied.map(a => a.engram_id)).toEqual(learned)
    expect(rec.result.applied_total + rec.result.not_applied).toBe(10)
    expect(rec.result.not_applied_reason).toMatch(/time/)
  })

  it('keeps an applied entry within its share even for an oversized matched id, and skips that write', async () => {
    const longId = `ENG-${'x'.repeat(70_000)}`
    let learnCalls = 0
    const rec = await plurHarnessAuditExtension.operations!.reconcile.run(
      { entries: [conflictEntry(0)], apply: true },
      reconcileCtx({ remaining: 120_000 }, {
        recall: async () => [{ id: longId, ...CONFLICT_ROW }],
        learn: async () => { learnCalls++; return { id: 'ENG-2026-12-23-001' } },
      }),
    ) as { result: ApplyAnswer }
    expect(bytes(rec)).toBeLessThanOrEqual(ANSWER_LIMIT)
    expect(learnCalls).toBe(0)
    expect(rec.result.applied_total).toBe(0)
    expect(rec.result.skipped_total).toBe(1)
    expect(rec.result.skipped[0].reason).toMatch(/too long/)
  })

  it('applies conflicts before drafts, so a stop leaves drafts, not tensions, undone', async () => {
    const clock = { remaining: 120_000 }
    const statements: string[] = []
    const entries = [uniqueEntry(0), uniqueEntry(1), uniqueEntry(2), conflictEntry(0), conflictEntry(1), conflictEntry(2)]
    const rec = await plurHarnessAuditExtension.operations!.reconcile.run(
      { entries, apply: true },
      reconcileCtx(clock, {
        recall: async (q: string) => (q.includes('deploy') ? [{ id: 'ENG-2026-1223-950', ...CONFLICT_ROW }] : []),
        learn: async (statement: string) => {
          statements.push(statement)
          if (statements.length === 3) clock.remaining = 1_000
          return { id: `ENG-2026-12-23-00${statements.length}` }
        },
      }),
    ) as { plan: PlanAnswer; result: ApplyAnswer }
    expect(rec.plan.summary.record_tension).toBe(3)
    expect(rec.plan.summary.promote_draft).toBe(3)
    expect(statements).toHaveLength(3)
    for (const s of statements) expect(s).toContain('DeployService')
    expect(rec.result.applied.map(a => a.kind)).toEqual(['record_tension', 'record_tension', 'record_tension'])
    expect(rec.result.not_applied).toBe(3)
  })
})
