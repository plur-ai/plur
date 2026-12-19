/**
 * RFC v2.1 — Caller-supplied `structured_data` preservation on `learn()`.
 *
 * Vertical extensions and scientific continual-learning callers write custom
 * metadata fields (such as `vertical`, `epistemic_status`, `hypothesis_id`,
 * `evidence`, `falsification_reason`, or namespaced sidecar blocks like
 * `quant: { ... }`) in `structured_data` on `learn()`. Core must:
 *  - validate `body`, `kind`, `outcome` strictly as before;
 *  - refuse PLUR bookkeeping keys (`_`-prefixed) and core-managed keys
 *    (`pin_request`, `enrichment`, `constructor`, `prototype`);
 *  - preserve caller-supplied JSON keys through `learn()`, YAML persistence,
 *    fresh-store reload, `recall()` / `recallHybrid()`, and enrichment merges;
 *  - remain 100% backward compatible when `structured_data` is omitted.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import {
  validateLearnStructuredData,
  enrichRow,
  StructuredDataError,
  MAX_CUSTOM_STRUCTURED_KEY_BYTES,
} from '../src/enrich.js'
import { setEmbeddingsEnabled } from '../src/embeddings.js'
import type { LlmFunction } from '../src/types.js'

describe('validateLearnStructuredData — RFC v2.1 custom/vertical preservation', () => {
  it('returns undefined when structured_data is omitted, undefined, null, or empty', () => {
    expect(validateLearnStructuredData(undefined)).toBeUndefined()
    expect(validateLearnStructuredData(null)).toBeUndefined()
    expect(validateLearnStructuredData({})).toBeUndefined()
    expect(validateLearnStructuredData({ body: undefined, vertical: undefined })).toBeUndefined()
  })

  it('preserves caller-supplied vertical and epistemic fields alongside body/kind/outcome', () => {
    const input = {
      body: 'When: evaluating walk-forward regime models. Do: require CSCV PBO < 0.30.',
      kind: 'failure_lesson' as const,
      outcome: 'failure',
      vertical: 'quant',
      epistemic_status: 'falsified',
      hypothesis_id: 'HYP-2026-042',
      evidence: [
        { run_id: 'wf-001', oos_sharpe: -0.799, sample_size: 5706 },
      ],
      falsification_reason: '3-state HMM walk-forward failed OOS across bear regimes',
      quant: {
        finding_type: 'negative_knowledge',
        market: 'crypto_perps',
        assets: ['BTC', 'ETH', 'SOL'],
        reconsider_when: ['full bear-bull-bear cycle validated with CSCV PBO < 0.30'],
        dsr: 0.92,
        live_verified: false,
        notes: null,
      },
    }

    const out = validateLearnStructuredData(input)!
    expect(out).toEqual(input)
    // Deep-cloned: mutating the caller's object does not mutate the validated output.
    input.quant.assets.push('DOGE')
    expect((out.quant as { assets: string[] }).assets).toEqual(['BTC', 'ETH', 'SOL'])
  })

  it('refuses bookkeeping, core-managed, prototype-pollution, non-JSON, and oversized custom keys', () => {
    expect(() => validateLearnStructuredData({ _outbox: { url: 'x' } })).toThrow(StructuredDataError)
    expect(() => validateLearnStructuredData({ _held: { by: 'ext' } })).toThrow(StructuredDataError)
    expect(() => validateLearnStructuredData(JSON.parse('{"__proto__":{"polluted":true}}'))).toThrow(StructuredDataError)
    expect(() => validateLearnStructuredData({ pin_request: { by: 'agent' } })).toThrow(StructuredDataError)
    expect(() => validateLearnStructuredData({ enrichment: { kind: 'rule' } })).toThrow(StructuredDataError)
    expect(() => validateLearnStructuredData({ constructor: {} })).toThrow(StructuredDataError)
    expect(() => validateLearnStructuredData({ prototype: {} })).toThrow(StructuredDataError)
    expect(() => validateLearnStructuredData({ '': 'blank' })).toThrow(StructuredDataError)
    expect(() => validateLearnStructuredData({ quant: { fn: () => {} } })).toThrow(StructuredDataError)
    expect(() => validateLearnStructuredData({ quant: { metric: Number.NaN } })).toThrow(StructuredDataError)
    expect(() => validateLearnStructuredData({ quant: { metric: Number.POSITIVE_INFINITY } })).toThrow(StructuredDataError)
    expect(() => validateLearnStructuredData({ quant: JSON.parse('{"constructor":{"x":1}}') })).toThrow(StructuredDataError)

    const circular: Record<string, unknown> = { a: 1 }
    circular.self = circular
    expect(() => validateLearnStructuredData({ quant: circular })).toThrow(StructuredDataError)

    const oversized = 'x'.repeat(MAX_CUSTOM_STRUCTURED_KEY_BYTES + 10)
    expect(() => validateLearnStructuredData({ quant: oversized })).toThrow(StructuredDataError)
  })
})

describe('learn() + YAML round-trip + recall + enrichment merge with custom structured_data', () => {
  let dir: string
  let plur: Plur

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'plur-sd-v21-'))
    writeFileSync(join(dir, 'config.yaml'), 'backend: yaml\n')
    setEmbeddingsEnabled(false, 'test: deterministic BM25')
    plur = new Plur({ path: dir, autoDiscover: false })
    await plur.ready()
  })

  afterEach(() => {
    setEmbeddingsEnabled(true)
    rmSync(dir, { recursive: true, force: true })
  })

  it('preserves custom structured_data through learn(), YAML on disk, reload, getById, and recall()', async () => {
    const customSd = {
      vertical: 'quant',
      epistemic_status: 'falsified',
      hypothesis_id: 'HYP-HMM-K3',
      evidence: [{ experiment: 'walk-forward-2026', oos_sharpe: -0.799 }],
      falsification_reason: 'Regime classifier overfit in-sample volatility clusters',
      quant: {
        finding_type: 'negative_knowledge',
        epistemic_status: 'falsified',
        failure_cause: 'hypothesis_false',
        market: 'crypto_perps',
        assets: ['BTC', 'ETH', 'SOL'],
        timeframe: '4h',
        reconsider_when: ['independent post-2026 dataset available'],
      },
    }

    const learned = await plur.learn(
      'Three-state Gaussian HMM regime switching fails walk-forward validation on xanthorperps',
      {
        scope: 'project:quant-research',
        domain: 'quant.regimes',
        structured_data: customSd,
      },
    )

    // Returned engram carries all caller-supplied structured_data keys
    expect(learned.structured_data).toMatchObject(customSd)

    // Raw engrams.yaml on disk contains every custom field
    const rawDoc = yaml.load(readFileSync(join(dir, 'engrams.yaml'), 'utf8')) as { engrams: Array<Record<string, unknown>> }
    const yamlRow = rawDoc.engrams.find(r => r.id === learned.id)!
    expect(yamlRow.structured_data).toMatchObject(customSd)

    // Fresh Plur instance reading from disk preserves everything through getById, list, recall, recallHybrid
    const reloaded = new Plur({ path: dir, autoDiscover: false })
    await reloaded.ready()

    const byId = await reloaded.getById(learned.id)
    expect(byId?.structured_data).toMatchObject(customSd)

    const recalled = await reloaded.recall('xanthorperps HMM regime', { scope: 'project:quant-research', limit: 5 })
    const hit = recalled.find(e => e.id === learned.id)
    expect(hit).toBeDefined()
    expect(hit!.structured_data).toMatchObject(customSd)

    const hybrid = await reloaded.recallHybrid('xanthorperps HMM regime', { scope: 'project:quant-research', limit: 5 })
    const hybridHit = hybrid.find(e => e.id === learned.id)
    expect(hybridHit).toBeDefined()
    expect(hybridHit!.structured_data).toMatchObject(customSd)
  })

  it('merges core capture fields, core bookkeeping, and enrichment with caller-supplied structured_data without losing either', async () => {
    const learned = await plur.learn(
      'Use Last Price triggers for liquid perpetual stop losses, valid until 30 June 2027',
      {
        scope: 'project:quant-research',
        domain: 'quant.execution',
        structured_data: {
          body: 'When: setting stop losses on liquid perps. Do: prefer Last Price over Mark Price.',
          kind: 'rule',
          outcome: 'success',
          vertical: 'quant',
          epistemic_status: 'confirmed',
          hypothesis_id: 'HYP-SL-001',
          evidence: ['backtest-5706-trades'],
        },
      },
    )

    expect(learned.knowledge_type?.memory_class).toBe('procedural')
    expect(learned.structured_data).toMatchObject({
      body: 'When: setting stop losses on liquid perps. Do: prefer Last Price over Mark Price.',
      kind: 'rule',
      outcome: 'success',
      vertical: 'quant',
      epistemic_status: 'confirmed',
      hypothesis_id: 'HYP-SL-001',
      evidence: ['backtest-5706-trades'],
    })
    // Core bookkeeping also survived alongside caller fields
    expect((learned.structured_data as Record<string, unknown>)._scopeSource).toBe('explicit')
    expect((learned.structured_data as Record<string, unknown>)._expiry_extracted).toMatchObject({
      valid_until: '2027-06-30',
    })

    // Direct enrichRow helper preserves every custom key alongside enrichment
    const enrichedDirect = enrichRow(
      learned,
      { kind: 'rule', task_family: 'research', outcome: 'success', applies_when: 'setting perp stop losses' },
      { model: 'test-model', version: 'plur-enrich-1' },
      '2026-12-19',
    )
    expect(enrichedDirect.structured_data).toMatchObject({
      body: 'When: setting stop losses on liquid perps. Do: prefer Last Price over Mark Price.',
      kind: 'rule',
      outcome: 'success',
      vertical: 'quant',
      epistemic_status: 'confirmed',
      hypothesis_id: 'HYP-SL-001',
      evidence: ['backtest-5706-trades'],
      enrichment: {
        kind: 'rule',
        task_family: 'research',
        outcome: 'success',
        applies_when: 'setting perp stop losses',
      },
    })

    // Full planEnrichment + applyEnrichmentPlan round-trip keeps both custom fields and enrichment
    const llm: LlmFunction = async (prompt: string) => {
      const items = JSON.parse(prompt.slice(prompt.indexOf('Items:') + 'Items:'.length)) as Array<{ id: string }>
      return JSON.stringify(items.map(i => ({
        id: i.id,
        kind: 'rule',
        task_family: 'research',
        outcome: 'success',
        applies_when: 'setting perpetual stop losses',
      })))
    }
    const plan = await plur.planEnrichment({ llm, model: 'test-model' })
    const applied = await plur.applyEnrichmentPlan(plan)
    expect(applied.applied).toHaveLength(1)

    const afterEnrich = (await plur.getById(learned.id))!
    expect(afterEnrich.structured_data).toMatchObject({
      body: 'When: setting stop losses on liquid perps. Do: prefer Last Price over Mark Price.',
      kind: 'rule',
      outcome: 'success',
      vertical: 'quant',
      epistemic_status: 'confirmed',
      hypothesis_id: 'HYP-SL-001',
      evidence: ['backtest-5706-trades'],
      enrichment: {
        kind: 'rule',
        task_family: 'research',
        outcome: 'success',
      },
    })
  })

  it('remains backward compatible when structured_data is omitted', async () => {
    const plain = await plur.learn('Always verify dates with a date utility before writing', {
      scope: 'global',
      domain: 'agent.dates',
    })
    expect(plain.statement).toBe('Always verify dates with a date utility before writing')
    // Only internal bookkeeping (if any), no unexpected user keys
    const userKeys = Object.keys(plain.structured_data ?? {}).filter(k => !k.startsWith('_'))
    expect(userKeys).toEqual([])

    const reloaded = new Plur({ path: dir, autoDiscover: false })
    await reloaded.ready()
    const hits = await reloaded.recall('verify dates utility', { limit: 5 })
    expect(hits.map(h => h.id)).toContain(plain.id)
  })

  it('still scans custom structured_data values through the secret leak guard', async () => {
    await expect(
      plur.learn('Benign quant research note', {
        scope: 'local',
        structured_data: {
          vertical: 'quant',
          evidence: { leaked_key: 'AKIAIOSFODNN7EXAMPLE' },
        },
      }),
    ).rejects.toThrow(/Secret detected/)
  })

  it('recognizes updated custom structured_data as new content on re-learn', async () => {
    const stmt = 'Cross-exchange funding basis widens before quarterly expiry'
    const first = await plur.learn(stmt, {
      scope: 'project:quant-research',
      structured_data: { vertical: 'quant', epistemic_status: 'untested', hypothesis_id: 'HYP-99' },
    })
    const same = await plur.learn(stmt, {
      scope: 'project:quant-research',
      structured_data: { hypothesis_id: 'HYP-99', epistemic_status: 'untested', vertical: 'quant' },
    })
    // Identical custom structured_data (even with different key order) deduplicates as before
    expect(same.id).toBe(first.id)

    const updated = await plur.learn(stmt, {
      scope: 'project:quant-research',
      structured_data: {
        vertical: 'quant',
        epistemic_status: 'falsified',
        hypothesis_id: 'HYP-99',
        falsification_reason: 'No excess return after maker/taker fees',
      },
    })
    expect(updated.id).not.toBe(first.id)
    expect(updated.structured_data).toMatchObject({
      epistemic_status: 'falsified',
      falsification_reason: 'No excess return after maker/taker fees',
    })
  })
})
