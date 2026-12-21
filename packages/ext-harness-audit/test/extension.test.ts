import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Plur } from '@plur-ai/core'
import {
  applyReconciliation,
  auditEntries,
  classifyAuditEntry,
  extractEntities,
  loadAllHarnessMemories,
  loadCursorMemory,
  planReconciliation,
  plurHarnessAuditExtension,
  type MemoryEntry,
} from '../src/index.js'

describe('@plur-ai/ext-harness-audit', () => {
  let home: string
  let work: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plur-ext-harness-audit-'))
    work = mkdtempSync(join(tmpdir(), 'plur-ext-harness-audit-work-'))
    writeFileSync(join(home, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  })

  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  })

  it('loads Cursor .cursor/rules/*.mdc and .cursorrules entries and aggregates all harnesses', () => {
    mkdirSync(join(work, '.cursor', 'rules'), { recursive: true })
    writeFileSync(
      join(work, '.cursor', 'rules', 'testing.mdc'),
      '---\ndescription: Run pnpm test before opening a PR\nalwaysApply: true\n---\nAlways run pnpm test before pushing changes.\n',
    )
    writeFileSync(join(work, '.cursorrules'), 'Prefer strict TypeScript settings across workspace packages.\n')
    mkdirSync(join(work, 'hermes', 'memories'), { recursive: true })
    writeFileSync(join(work, 'hermes', 'memories', 'USER.md'), 'Prefers short bullet summaries')

    const cursor = loadCursorMemory(work)
    expect(cursor).toHaveLength(2)
    expect(cursor[0]).toMatchObject({ source: 'cursor:testing.mdc', description: 'Run pnpm test before opening a PR' })
    expect(cursor[1].source).toBe('cursor:.cursorrules')

    const all = loadAllHarnessMemories({
      cwd: work,
      claudeRoot: join(work, 'missing-claude'),
      env: { HERMES_HOME: join(work, 'hermes') },
    })
    expect(all.harnesses).toEqual({ 'claude-code': 0, hermes: 1, cursor: 2 })
    expect(all.entries).toHaveLength(3)
  })

  it('classifies conflicts, duplicates, snapshots, orphans, and durable entries', () => {
    const base: MemoryEntry = {
      source: 'cursor:rules.mdc',
      topic: 'deploy-target',
      description: 'DeployService runs on primary cluster',
      body: 'DeployService runs on primary cluster with automatic rollback.',
      filepath: '/repo/.cursor/rules/rules.mdc',
      ageDays: 5,
    }
    const conflict = classifyAuditEntry(base, [{
      id: 'ENG-2026-07-01-001',
      statement: 'DeployService has been retired and replaced by ReleaseWorker',
      activation: { retrieval_strength: 0.9 },
    }])
    expect(conflict.classification).toBe('conflict')

    const dup = classifyAuditEntry(base, [{
      id: 'ENG-2026-07-01-002',
      statement: 'DeployService runs on primary cluster with automatic rollback enabled',
      activation: { retrieval_strength: 0.85 },
    }])
    expect(dup.classification).toBe('duplicate')

    const snap = classifyAuditEntry({ ...base, body: 'Currently PR #42 has 150 tests passing on v0.25.1' }, [])
    expect(snap.classification).toBe('snapshot')

    const orphan = classifyAuditEntry({ ...base, ageDays: 90 }, [])
    expect(orphan.classification).toBe('orphan')
    expect(extractEntities('see ENG-2026-07-26-015 and DeployService').has('ENG-2026-07-26-015')).toBe(true)
  })

  it('builds a dry-run reconciliation plan and runs audit/reconcile operations via Plur', async () => {
    const plur = new Plur({
      path: home,
      autoDiscover: false,
      extensions: [{
        extension: plurHarnessAuditExtension,
        permissions: ['memory-text', 'write-memories', 'operations'],
      }],
    })
    await plur.ready()

    const entries: MemoryEntry[] = [
      {
        source: 'cursor:style.mdc',
        topic: 'style',
        description: 'Use pnpm workspace scripts instead of raw npm commands',
        body: 'Use pnpm workspace scripts instead of raw npm commands.',
        filepath: join(work, '.cursor', 'rules', 'style.mdc'),
        ageDays: 3,
      },
    ]

    const report = await auditEntries(
      { recall: (q, limit) => plur.recallHybrid(q, { limit }) },
      'cursor',
      entries,
    )
    const dryPlan = planReconciliation(report, { scope: 'global', dryRun: true })
    expect(dryPlan.summary.promote_draft).toBe(1)

    const dryRes = await plur.callExtension('plur-harness-audit', 'reconcile', { entries, apply: false }) as {
      plan: { dry_run: boolean; summary: { promote_draft: number } }
    }
    expect(dryRes.plan.dry_run).toBe(true)
    expect(dryRes.plan.summary.promote_draft).toBe(1)

    const applyRes = await plur.callExtension('plur-harness-audit', 'reconcile', { entries, apply: true }) as {
      result: { applied: Array<{ kind: string; engram_id: string }> }
    }
    expect(applyRes.result.applied).toHaveLength(1)
    expect(applyRes.result.applied[0].kind).toBe('promote_draft')

    const checks = await plur.extensionChecks()
    expect(checks.some(c => c.extension === 'plur-harness-audit' && c.check === 'harness-consistency' && c.status === 'ok')).toBe(true)

    // A-07: arbitrary cwd is refused via extension operations
    await expect(
      plur.callExtension('plur-harness-audit', 'audit', { source: 'cursor', cwd: '/etc' }),
    ).rejects.toThrow(/arbitrary "cwd"/)
  })

  it('skips symlinks and oversized files in harness loaders and preserves full rule bodies without orphan drafts (A-07, A-13)', async () => {
    const outsideSecret = join(home, 'secret.txt')
    writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_FILE')
    mkdirSync(join(work, '.cursor', 'rules'), { recursive: true })
    symlinkSync(outsideSecret, join(work, '.cursor', 'rules', 'escape.mdc'))
    writeFileSync(join(work, '.cursor', 'rules', 'oversized.mdc'), 'x'.repeat(300 * 1024))
    writeFileSync(
      join(work, '.cursor', 'rules', 'full-rule.mdc'),
      '---\ndescription: Deployment safety checklist for production\n---\nNever skip migration dry-run before promoting production containers.\n',
    )

    const loaded = loadCursorMemory(work)
    expect(loaded).toHaveLength(1)
    expect(loaded[0].source).toBe('cursor:full-rule.mdc')

    // A-13: candidateStatement preserves substantive body alongside description
    const plan = planReconciliation({
      source: 'cursor',
      scanned: 1,
      counts: { durable: 1 },
      findings: [{ entry: loaded[0], classification: 'durable', matchedEngrams: [], reason: 'unique' }],
    })
    expect(plan.actions[0].statement).toContain('Deployment safety checklist')
    expect(plan.actions[0].statement).toContain('Never skip migration dry-run')

    // A-13: pre-flight canNoteContradiction prevents orphan drafts, and self-contradiction is guarded
    let draftCalls = 0
    let tensionCalls = 0
    const tensionPlan = planReconciliation({
      source: 'cursor',
      scanned: 2,
      counts: { conflict: 2 },
      findings: [
        {
          entry: loaded[0],
          classification: 'conflict',
          matchedEngrams: [{ id: 'ENG-PACK-001', statement: 'Pack rule', strength: 0.9 }],
          reason: 'conflicts with pack',
        },
        {
          entry: loaded[0],
          classification: 'conflict',
          matchedEngrams: [{ id: 'ENG-SELF-001', statement: 'Self rule', strength: 0.9 }],
          reason: 'conflicts with self',
        },
      ],
    })
    const res = await applyReconciliation(
      {
        canNoteContradiction: async (id) => id !== 'ENG-PACK-001',
        learnDraft: async () => { draftCalls++; return { id: 'ENG-SELF-001' } },
        noteContradiction: async () => { tensionCalls++ },
      },
      tensionPlan,
    )
    expect(draftCalls).toBe(1) // ENG-PACK-001 skipped BEFORE learnDraft
    expect(tensionCalls).toBe(0) // self-contradiction guarded
    expect(res.skipped).toHaveLength(1)
    expect(res.applied).toHaveLength(1)
    expect(res.applied[0].warning).toContain('self-contradiction')
  })

  it('blocks symlinked .cursor/rules dirs, bounds entries payloads, and skips non-editable secondary targets before creating orphan drafts (ADV-04, ADV-05, DL-07, GE-04)', async () => {
    // ADV-04: symlinked .cursor/rules directory pointing outside work is refused
    const outsideDir = join(home, 'outside-rules')
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, 'leak.mdc'), 'Secret outside rule content')
    const symWork = join(home, 'sym-work')
    mkdirSync(join(symWork, '.cursor'), { recursive: true })
    symlinkSync(outsideDir, join(symWork, '.cursor', 'rules'))
    expect(loadCursorMemory(symWork)).toEqual([])

    // Secondary read-only store containing a conflicting engram (DL-07 / GE-04)
    const teamStorePath = join(home, 'team-engrams.yaml')
    writeFileSync(
      teamStorePath,
      [
        'engrams:',
        '  - id: ENG-2026-0101-950',
        '    version: 2',
        '    status: active',
        '    type: architectural',
        '    scope: global',
        '    statement: "DeployService has been retired and replaced by ReleaseWorker"',
        '    tags: []',
        '    activation:',
        '      retrieval_strength: 0.9',
        '      storage_strength: 1.0',
        '      frequency: 5',
        '      last_accessed: "2026-12-20"',
        '    feedback_signals:',
        '      positive: 2',
        '      negative: 0',
        '      neutral: 0',
        '',
      ].join('\n'),
    )
    writeFileSync(
      join(home, 'config.yaml'),
      `embeddings:\n  enabled: false\nindex: false\nstores:\n  - scope: group:acme/eng\n    path: ${JSON.stringify(teamStorePath)}\n`,
    )
    const plur = new Plur({
      path: home,
      autoDiscover: false,
      extensions: [{
        extension: plurHarnessAuditExtension,
        permissions: ['memory-text', 'write-memories', 'operations'],
      }],
    })
    await plur.ready()

    // ADV-05: oversized entries payload and >500 entries refused
    await expect(
      plur.callExtension('plur-harness-audit', 'audit', {
        entries: [{ source: 'inline', topic: 'x', description: 'y', body: 'z'.repeat(9000), filepath: '', ageDays: 0 }],
      }),
    ).rejects.toThrow(/exceeds 8192/)
    await expect(
      plur.callExtension('plur-harness-audit', 'audit', {
        entries: Array.from({ length: 501 }, () => ({ source: 'inline', topic: 'x', description: 'y', body: 'ok', filepath: '', ageDays: 0 })),
      }),
    ).rejects.toThrow(/at most 500/)

    // DL-07 / GE-04: real Plur extension reconcile skips non-primary secondary-store conflict BEFORE writing an orphan draft
    const beforeCount = (await plur.list({ scope: 'global' })).length
    const rec = await plur.callExtension('plur-harness-audit', 'reconcile', {
      apply: true,
      entries: [{
        source: 'cursor:deploy.mdc',
        topic: 'deploy',
        description: 'DeployService runs on primary cluster',
        body: 'DeployService runs on primary cluster with automatic rollback enabled.',
        filepath: join(work, '.cursor', 'rules', 'deploy.mdc'),
        ageDays: 1,
      }],
    }) as { result: { applied: unknown[]; skipped: Array<{ reason: string }> } }
    const afterCount = (await plur.list({ scope: 'global' })).length
    expect(rec.result.skipped.length).toBeGreaterThanOrEqual(1)
    expect(rec.result.skipped[0].reason).toContain('cannot be linked in a local tension')
    expect(afterCount).toBe(beforeCount)
    plur.close()
  })

  it('declares needsLocalRecords in code and package.json manifest and refuses audit/reconcile while skipping harness check in remote-only mode (R3-04, R3-GE-04, R4-02)', async () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
      plur: { extension: { needsLocalRecords?: boolean; permissions?: string[] } }
    }
    expect(plurHarnessAuditExtension.needsLocalRecords).toBe(true)
    expect(pkg.plur.extension.needsLocalRecords).toBe(true)
    expect(pkg.plur.extension.permissions).toContain('local-records')
    const fakeCtx = {
      home,
      remoteOnly: true,
      memory: {
        list: async () => [],
        recall: async () => [],
        getById: async () => null,
        learn: async () => ({ id: 'ENG-1' }),
        noteContradiction: async () => {},
        similarity: async () => ({ mode: 'keyword', pairs: [] }),
        now: () => new Date(),
      },
      llm: async () => '',
    } as unknown as Parameters<NonNullable<typeof plurHarnessAuditExtension.operations>['audit']['run']>[1]
    await expect(
      plurHarnessAuditExtension.operations!.audit.run({ source: 'all' }, fakeCtx),
    ).rejects.toThrow(/remote-only/)
    await expect(
      plurHarnessAuditExtension.operations!.reconcile.run({ source: 'all' }, fakeCtx),
    ).rejects.toThrow(/remote-only/)
    const check = await plurHarnessAuditExtension.checks![0].run(fakeCtx)
    expect(check.status).toBe('ok')
    expect(check.detail).toContain('remote-only')
  })
})
