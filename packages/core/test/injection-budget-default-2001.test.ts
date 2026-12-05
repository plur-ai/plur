/**
 * #2001: one default injection budget, 4000 tokens, in one place. Every
 * reader of `injection_budget` (inject, pin fit, the hard tier cap, the pin
 * quota, `injectionBudget()` that the adapters call) falls back to the same
 * constant when config.yaml does not set it.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur, DEFAULT_INJECTION_BUDGET } from '../src/index.js'
import { buildLargeFixture, writeFixtureStore, LARGE_QUERY } from './helpers/injection-fixture.js'

const dirs: string[] = []
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'plur-budget-2001-'))
  dirs.push(d)
  return d
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

describe('default injection budget (#2001)', () => {
  it('is one exported constant of 4000 tokens', () => {
    expect(DEFAULT_INJECTION_BUDGET).toBe(4000)
  })

  it('injectionBudget() answers 4000 when config.yaml does not set it', () => {
    const plur = new Plur({ path: tmp() })
    expect(plur.injectionBudget()).toBe(4000)
  })

  it('injectionBudget() answers the configured value when set', () => {
    const d = tmp()
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'config.yaml'), 'injection_budget: 1234\n')
    expect(new Plur({ path: d }).injectionBudget()).toBe(1234)
  })

  it('an inject without a budget fills past the old 2000 and stays within 4000', async () => {
    const d = tmp()
    writeFixtureStore(d, buildLargeFixture(600).engrams, 'embeddings:\n  enabled: false\nindex: false\n')
    const plur = new Plur({ path: d })
    const r = await plur.inject(LARGE_QUERY)
    expect(r.tokens_used).toBeGreaterThan(2000)
    expect(r.tokens_used).toBeLessThanOrEqual(4000)
  })

  it('the pin fit report uses the same default', async () => {
    const plur = new Plur({ path: tmp() })
    const report = await plur.pinFitReport()
    expect(report.budget).toBe(4000)
  })
})
