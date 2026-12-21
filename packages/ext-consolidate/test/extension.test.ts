import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
})
