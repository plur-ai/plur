/**
 * Open Engram Standard v2.1 tests:
 *  1. Top-level `verticals` (namespaced domain-vertical extension bags)
 *  2. Top-level `epistemic` + `reconsider_when` (negative knowledge stays active & visibly marked)
 *  3. Custom `structured_data` key preservation (PR #2064) alongside core key validation
 *  4. Wire transport (`buildWireBody`) and YAML persistence round-trips
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Plur,
  MAX_CUSTOM_STRUCTURED_KEY_BYTES,
  MAX_VERTICAL_NAMESPACE_BYTES,
  formatLayer1,
  formatLayer2,
  formatLayer3,
  validateEpistemic,
  validateLearnStructuredData,
  validateReconsiderWhen,
  validateVerticals,
} from '../src/index.js'
import { EngramSchema } from '../src/schemas/engram.js'
import { buildWireBody } from '../src/store/remote-store.js'
import type { WireEngram } from '../src/inject.js'

describe('Open Engram Standard v2.1 — structured_data custom key preservation (#2064)', () => {
  it('preserves custom JSON keys alongside validated core keys', () => {
    const out = validateLearnStructuredData({
      body: 'When: backtesting momentum strategies.',
      kind: 'experience',
      outcome: 'failure',
      experiment_id: 'EXP-42',
      metrics: { sharpe: -0.3, trades: 120, tags: ['sol', '15m'] },
    })
    expect(out).toEqual({
      body: 'When: backtesting momentum strategies.',
      kind: 'experience',
      outcome: 'failure',
      experiment_id: 'EXP-42',
      metrics: { sharpe: -0.3, trades: 120, tags: ['sol', '15m'] },
    })
  })

  it('rejects _-prefixed keys, reserved keys, prototype keys, oversize keys, and excessive depth', () => {
    expect(() => validateLearnStructuredData({ _outbox: {} })).toThrow(/structured_data/)
    expect(() => validateLearnStructuredData({ pin_request: {} })).toThrow(/reserved/)
    expect(() => validateLearnStructuredData({ enrichment: {} })).toThrow(/reserved/)
    expect(() => validateLearnStructuredData({ nested: JSON.parse('{"__proto__":{"polluted":true}}') })).toThrow(/forbidden/)
    expect(() => validateLearnStructuredData({ big: 'a'.repeat(MAX_CUSTOM_STRUCTURED_KEY_BYTES + 1) })).toThrow(/bytes/)

    let deep: Record<string, unknown> = { leaf: 1 }
    for (let i = 0; i < 20; i++) deep = { child: deep }
    expect(() => validateLearnStructuredData({ deep })).toThrow(/depth/)
  })
})

describe('Open Engram Standard v2.1 — verticals, epistemic, reconsider_when validation', () => {
  it('validates verticals namespaces and size bounds', () => {
    expect(validateVerticals({ trading: { asset: 'SOL', timeframe: '4h' }, 'bio_lab': { assay: 'ELISA' } })).toEqual({
      trading: { asset: 'SOL', timeframe: '4h' },
      bio_lab: { assay: 'ELISA' },
    })
    expect(() => validateVerticals({ Trading: {} })).toThrow(/invalid namespace/)
    expect(() => validateVerticals({ a: {} })).toThrow(/invalid namespace/)
    expect(() => validateVerticals({ _internal: {} })).toThrow(/invalid namespace/)
    expect(() => validateVerticals({ trading: ['not', 'an', 'object'] })).toThrow(/plain object/)
    expect(() => validateVerticals({ trading: { blob: 'x'.repeat(MAX_VERTICAL_NAMESPACE_BYTES + 1) } })).toThrow(/bytes/)
  })

  it('validates epistemic status, failure_cause, and refs', () => {
    expect(validateEpistemic({
      status: 'falsified',
      failure_cause: 'hypothesis_false',
      evidence_refs: ['exp-2026-01'],
      contradictory_refs: ['exp-2026-02', ' '],
    })).toEqual({
      status: 'falsified',
      failure_cause: 'hypothesis_false',
      evidence_refs: ['exp-2026-01'],
      contradictory_refs: ['exp-2026-02'],
    })
    expect(() => validateEpistemic({ status: 'bogus' })).toThrow(/epistemic/)
    expect(() => validateEpistemic({ status: 'falsified', failure_cause: 'nope' })).toThrow(/epistemic/)
  })

  it('validates reconsider_when conditions', () => {
    expect(validateReconsiderWhen(['when fees drop below 5 bps', '  '])).toEqual(['when fees drop below 5 bps'])
    expect(() => validateReconsiderWhen('not-an-array')).toThrow(/reconsider_when/)
    expect(() => validateReconsiderWhen([123])).toThrow(/reconsider_when/)
  })

  it('keeps engram.version at 2 and validates full v2.1 shape through EngramSchema', () => {
    const parsed = EngramSchema.parse({
      id: 'ENG-2026-12-20-001',
      status: 'active',
      type: 'architectural',
      scope: 'global',
      statement: 'Cross-encoder reranking on 15ms latency budget failed p95 target.',
      verticals: { ml_eval: { benchmark: 'LongMemEval-S', p95_ms: 48 } },
      epistemic: {
        status: 'falsified',
        failure_cause: 'implementation_defect',
        contradictory_refs: ['bench-2026-12-20'],
      },
      reconsider_when: ['when ONNX INT8 reranker drops p95 under 10ms'],
    })
    expect(parsed.version).toBe(2)
    expect(parsed.status).toBe('active')
    expect(parsed.verticals?.ml_eval).toEqual({ benchmark: 'LongMemEval-S', p95_ms: 48 })
    expect(parsed.epistemic?.status).toBe('falsified')
    expect(parsed.reconsider_when).toEqual(['when ONNX INT8 reranker drops p95 under 10ms'])
  })
})

describe('Open Engram Standard v2.1 — end-to-end store, recall, injection & wire round-trip', () => {
  let dir: string
  let plur: Plur

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-spec-v21-'))
    plur = new Plur({ path: dir, autoDiscover: false })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('persists verticals, epistemic, reconsider_when, and custom structured_data across reloads', async () => {
    const saved = await plur.learn('Grid bot martingale sizing improves Sharpe in choppy markets', {
      scope: 'global',
      domain: 'trading.execution',
      tags: ['martingale', 'sharpe', 'backtest'],
      structured_data: {
        kind: 'failure_lesson',
        outcome: 'failure',
        experiment_run: 'bt-2026-12-20',
      },
      verticals: {
        trading: { pair: 'SOL-PERP', max_drawdown_pct: 41.2 },
      },
      epistemic: {
        status: 'falsified',
        failure_cause: 'hypothesis_false',
        contradictory_refs: ['backtest://sol-perp-2026q4'],
      },
      reconsider_when: ['when volatility regime stays below 35% annualized for 90 days'],
    })

    expect(saved.status).toBe('active')
    expect(saved.verticals).toEqual({ trading: { pair: 'SOL-PERP', max_drawdown_pct: 41.2 } })
    expect(saved.epistemic?.status).toBe('falsified')
    expect(saved.reconsider_when).toEqual(['when volatility regime stays below 35% annualized for 90 days'])
    expect((saved.structured_data as Record<string, unknown>).experiment_run).toBe('bt-2026-12-20')

    // Reload from disk with a fresh Plur instance
    const reloaded = new Plur({ path: dir, autoDiscover: false })
    const fetched = await reloaded.getById(saved.id)
    expect(fetched).not.toBeNull()
    expect(fetched!.status).toBe('active')
    expect(fetched!.verticals).toEqual({ trading: { pair: 'SOL-PERP', max_drawdown_pct: 41.2 } })
    expect(fetched!.epistemic).toEqual({
      status: 'falsified',
      failure_cause: 'hypothesis_false',
      contradictory_refs: ['backtest://sol-perp-2026q4'],
    })
    expect(fetched!.reconsider_when).toEqual(['when volatility regime stays below 35% annualized for 90 days'])
    expect((fetched!.structured_data as Record<string, unknown>).experiment_run).toBe('bt-2026-12-20')

    // Falsified engrams stay active and surface in recall and injection with explicit markers
    const recalled = await reloaded.recall('martingale sizing Sharpe', { limit: 5 })
    expect(recalled.map(e => e.id)).toContain(saved.id)

    const wire = { ...fetched!, confidence_score: 0.5 } as unknown as WireEngram
    expect(formatLayer1(wire)).toContain('[FALSIFIED: hypothesis_false]')
    expect(formatLayer2(wire)).toContain('[FALSIFIED: hypothesis_false]')
    expect(formatLayer2(wire)).toContain('Reconsider when: when volatility regime stays below 35% annualized for 90 days')
    expect(formatLayer3(wire)).toContain('[FALSIFIED: hypothesis_false]')
    expect(formatLayer3(wire)).toContain('Reconsider when: when volatility regime stays below 35% annualized for 90 days')

    // Wire payload carries v2.1 top-level fields when present
    const wireJson = JSON.parse(buildWireBody(fetched!)) as Record<string, unknown>
    expect(wireJson.verticals).toEqual({ trading: { pair: 'SOL-PERP', max_drawdown_pct: 41.2 } })
    expect(wireJson.epistemic).toEqual({
      status: 'falsified',
      failure_cause: 'hypothesis_false',
      contradictory_refs: ['backtest://sol-perp-2026q4'],
    })
    expect(wireJson.reconsider_when).toEqual(['when volatility regime stays below 35% annualized for 90 days'])
  })

  it('does not swallow re-learn when custom structured_data or verticals change', async () => {
    const first = await plur.learn('Use batch size 32 for BGE-small CPU inference', {
      scope: 'global',
      structured_data: { batch_size: 32 },
    })
    const second = await plur.learn('Use batch size 32 for BGE-small CPU inference', {
      scope: 'global',
      structured_data: { batch_size: 32, device: 'x86-avx2' },
    })
    expect(second.id).not.toBe(first.id)
    expect((second.structured_data as Record<string, unknown>).device).toBe('x86-avx2')
  })
})
