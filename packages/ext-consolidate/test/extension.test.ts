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
})
