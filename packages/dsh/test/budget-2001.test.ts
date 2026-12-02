/**
 * #2001 — the dsh memory block's default ceiling is the same 4000 tokens as
 * core's default `injection_budget`, so a dsh agent and every other harness
 * get the same amount of memory unless someone configures otherwise.
 */
import { describe, expect, it } from 'vitest'
import { DEFAULT_INJECTION_BUDGET } from '@plur-ai/core'
import { cfg } from './helpers/config.js'

describe('dsh injection budget (#2001)', () => {
  it('defaults to core\'s default injection budget', () => {
    expect(cfg({}).injectionBudget).toBe(DEFAULT_INJECTION_BUDGET)
    expect(cfg({}).injectionBudget).toBe(4000)
  })
  it('a configured budget still wins', () => {
    expect(cfg({ injectionBudget: 1234 }).injectionBudget).toBe(1234)
  })
})
