/**
 * #2001 — the dsh memory block's default ceiling is core's `injection_budget`
 * (DEFAULT_INJECTION_BUDGET, 4000, when the store sets none), so a dsh agent and
 * every other harness get the same amount of memory unless someone configures
 * otherwise. Since #2002 dsh reads it from PLUR instead of copying the number.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_INJECTION_BUDGET } from '@plur-ai/core'
import { createEngine } from '../src/engine.js'
import { cfg } from './helpers/config.js'

describe('dsh injection budget (#2001)', () => {
  it('defaults to core\'s default injection budget', async () => {
    expect(cfg({}).injectionBudget).toBeUndefined()
    const store = mkdtempSync(join(tmpdir(), 'plur-budget-2001-'))
    try {
      expect(await createEngine(cfg({ path: store })).injectionBudget()).toBe(DEFAULT_INJECTION_BUDGET)
    } finally {
      rmSync(store, { recursive: true, force: true })
    }
  })
  it('a configured budget still wins', () => {
    expect(cfg({ injectionBudget: 1234 }).injectionBudget).toBe(1234)
  })
})
