import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Plur, PlurError } from '@plur-ai/core'
import {
  ConsolidateApplyDisabledError,
  ConsolidateError,
  ConsolidatePlanInvalidError,
  ConsolidateTrialRequiredError,
  mergeEngrams,
  nonBaseMembersCarryContent,
  plurConsolidateExtension,
} from '../src/index.js'

describe('plur-consolidate extension', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plur-ext-consolidate-'))
    writeFileSync(join(home, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  })

  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
  })

  it('keeps consolidation error subclasses inheriting from PlurError with stable codes', () => {
    const cases: Array<[Error, string, string]> = [
      [new ConsolidateError('c'), 'ConsolidateError', 'consolidate'],
      [new ConsolidateApplyDisabledError(), 'ConsolidateApplyDisabledError', 'consolidate_apply_disabled'],
      [new ConsolidateTrialRequiredError('P-1'), 'ConsolidateTrialRequiredError', 'consolidate_trial_required'],
      [new ConsolidatePlanInvalidError('invalid'), 'ConsolidatePlanInvalidError', 'consolidate_plan_invalid'],
    ]
    for (const [err, name, code] of cases) {
      expect(err).toBeInstanceOf(Error)
      expect(err).toBeInstanceOf(PlurError)
      expect(err.name).toBe(name)
      expect((err as PlurError).code).toBe(code)
    }
  })

  it('registers with Plur and runs preview operation + consolidation-queue check', async () => {
    const plur = new Plur({
      path: home,
      autoDiscover: false,
      extensions: [{
        extension: plurConsolidateExtension,
        permissions: ['memory-text', 'write-memories', 'model-calls', 'operations'],
      }],
    })
    await plur.ready()
    await plur.learn('Always verify database backups before running schema migrations', { scope: 'global' })
    await plur.learn('Always verify database backups before running schema migrations in production', { scope: 'global' })

    const preview = await plur.callExtension('plur-consolidate', 'preview', { threshold: 0.5 }) as {
      analyzed: number
      cluster_count: number
    }
    expect(preview.analyzed).toBe(2)
    expect(preview.cluster_count).toBeGreaterThanOrEqual(1)

    const checks = await plur.extensionChecks()
    expect(checks.some(c => c.extension === 'plur-consolidate' && c.check === 'consolidation-queue' && c.status === 'ok')).toBe(true)
  })

  it('flags non-base v2.1 metadata as protected content and preserves it during mergeEngrams (A-06)', () => {
    const base = {
      id: 'ENG-2026-0101-001',
      version: 2,
      status: 'active',
      type: 'procedural',
      scope: 'global',
      statement: 'Base statement',
      tags: ['ops'],
      activation: { retrieval_strength: 0.9, storage_strength: 1.0, frequency: 3, last_accessed: '2026-12-20' },
      feedback_signals: { positive: 1, negative: 0, neutral: 0 },
      write_count: 2,
    } as never
    const secondary = {
      id: 'ENG-2026-0101-002',
      version: 2,
      status: 'active',
      type: 'procedural',
      scope: 'global',
      statement: 'Secondary statement',
      tags: ['db'],
      epistemic: { status: 'falsified', failure_cause: 'Broke on v2' },
      reconsider_when: ['v3 ships'],
      verticals: { trading: { venue: 'spot' } },
      measured_under: { env: 'prod' },
      contraindications: ['Never during maintenance'],
      activation: { retrieval_strength: 0.6, storage_strength: 1.0, frequency: 1, last_accessed: '2026-12-19' },
      feedback_signals: { positive: 0, negative: 0, neutral: 0 },
      write_count: 1,
    } as never

    expect(nonBaseMembersCarryContent([base, secondary])).toBe(true)
    const merged = mergeEngrams([base, secondary], {
      id: 'ENG-2026-0101-003',
      statement: 'Merged statement',
      now: '2026-12-21T00:00:00Z',
      planId: 'plan-1',
      clusterId: 'c-1',
    })
    expect(merged.epistemic?.status).toBe('falsified')
    expect(merged.reconsider_when).toEqual(['v3 ships'])
    expect(merged.verticals).toEqual({ trading: { venue: 'spot' } })
    expect(merged.measured_under).toEqual({ env: 'prod' })
    expect(merged.contraindications).toEqual(['Never during maintenance'])
  })

  it('protects non-base custom structured_data and outcome in member_content and merges custom keys without clobbering base (DL-06)', () => {
    const base = {
      id: 'ENG-2026-0101-101',
      version: 2,
      status: 'active',
      type: 'procedural',
      scope: 'global',
      statement: 'Base custom sd statement',
      tags: [],
      structured_data: { shared_key: 'from-base', base_only: true },
      activation: { retrieval_strength: 0.9, storage_strength: 1.0, frequency: 2, last_accessed: '2026-12-20' },
      feedback_signals: { positive: 1, negative: 0, neutral: 0 },
      write_count: 2,
    } as never
    const secondary = {
      id: 'ENG-2026-0101-102',
      version: 2,
      status: 'active',
      type: 'procedural',
      scope: 'global',
      statement: 'Secondary custom sd statement',
      tags: [],
      outcome: 'prevented outage',
      structured_data: { shared_key: 'from-secondary', ext_payload: { preserved: 42 }, _internal: { skip: true } },
      activation: { retrieval_strength: 0.5, storage_strength: 1.0, frequency: 1, last_accessed: '2026-12-19' },
      feedback_signals: { positive: 0, negative: 0, neutral: 0 },
      write_count: 1,
    } as never

    expect(nonBaseMembersCarryContent([base, secondary])).toBe(true)
    const merged = mergeEngrams([base, secondary], {
      id: 'ENG-2026-0101-103',
      statement: 'Merged custom sd statement',
      now: '2026-12-21T00:00:00Z',
      planId: 'plan-2',
      clusterId: 'c-2',
    })
    const sd = (merged.structured_data ?? {}) as Record<string, unknown>
    expect(sd.shared_key).toBe('from-base')
    expect(sd.base_only).toBe(true)
    expect(sd.ext_payload).toEqual({ preserved: 42 })
    expect(sd._internal).toBeUndefined()
  })

  it('declares needsLocalRecords in code and package.json manifest and enforces remote-only guards (R3-GE-04, R4-02)', async () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
      plur: { extension: { needsLocalRecords?: boolean; permissions?: string[] } }
    }
    expect(plurConsolidateExtension.needsLocalRecords).toBe(true)
    expect(pkg.plur.extension.needsLocalRecords).toBe(true)
    expect(pkg.plur.extension.permissions).toContain('local-records')
    const remoteCtx = {
      home,
      remoteOnly: true,
      memory: { list: async () => [], similarity: async () => ({ mode: 'keyword', pairs: [] }) },
      llm: async () => '',
    } as unknown as Parameters<NonNullable<typeof plurConsolidateExtension.operations>['preview']['run']>[1]
    await expect(plurConsolidateExtension.operations!.preview.run({}, remoteCtx)).rejects.toThrow(/remote-only/)
    await expect(plurConsolidateExtension.operations!.plan.run({}, remoteCtx)).rejects.toThrow(/remote-only/)
    const check = await plurConsolidateExtension.checks![0].run(remoteCtx)
    expect(check.status).toBe('ok')
    expect(check.detail).toContain('remote-only')
  })
})
