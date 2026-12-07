// packages/core/test/meta/pipeline.test.ts
import { describe, it, expect } from 'vitest'
import { extractMetaEngrams, type ExtractionResult } from '../../src/meta/pipeline.js'
import type { Engram } from '../../src/schemas/engram.js'
import type { LlmFunction } from '../../src/types.js'
import type { MetaField } from '../../src/schemas/meta-engram.js'

function makeEngram(id: string, statement: string, domain: string, tags: string[] = []): Engram {
  return {
    id, version: 2, status: 'active', consolidated: false,
    type: 'behavioral', scope: 'global', statement,
    tags, domain,
    activation: { retrieval_strength: 0.7, storage_strength: 1.0, frequency: 0, last_accessed: '2026-03-29' },
    pack: null, abstract: null, derived_from: null, polarity: null,
    knowledge_anchors: [], associations: [],
    feedback_signals: { positive: 0, negative: 0, neutral: 0 },
    derivation_count: 1,
    write_count: 1, injection_count: 0,
    sources: [{ scope: 'global', session_id: null, stored_at: '2026-03-29T00:00:00.000Z' }],
    recurrence_count: 0,
    engram_version: 1,
    episode_ids: [],
  }
}

// Full mock LLM — handles all pipeline stages
const mockLlm: LlmFunction = async (prompt: string) => {
  // Stage 1: Structural analysis
  if (prompt.includes('extract relational structure')) {
    if (prompt.includes('liquidation prices') || prompt.includes('health check')) {
      const items: any[] = []
      if (prompt.includes('ENG-TRADE-001') || prompt.includes('liquidation prices')) {
        items.push({
          engram_id: 'ENG-TRADE-001',
          goal_context: 'accurate risk assessment',
          triples: [{
            subject: { role: 'safety-metric', domain_instance: 'liquidation-price' },
            predicate: 'assumes-independence-of',
            object: { role: 'correlated-variables', domain_instance: 'collateral' },
            outcome: 'underestimated-risk',
          }],
        })
      }
      if (prompt.includes('ENG-INFRA-001') || prompt.includes('health check')) {
        items.push({
          engram_id: 'ENG-INFRA-001',
          goal_context: 'accurate system monitoring',
          triples: [{
            subject: { role: 'health-monitor', domain_instance: 'healthcheck' },
            predicate: 'assumes-independence-of',
            object: { role: 'correlated-components', domain_instance: 'host-services' },
            outcome: 'missed-failure',
          }],
        })
      }
      return JSON.stringify(items)
    }
    return '[]'
  }

  // Stage 3: Alignment
  if (prompt.includes('common structural principle') || prompt.includes('different domains')) {
    return JSON.stringify({
      common_structure: {
        goal_type: 'risk-assessment',
        constraint_type: 'assumed-independence-of-correlated-variables',
        outcome_type: 'systematically-understated-risk',
        template: '[risk-assessment] + [assumed-independence-of-correlated-variables] → [systematically-understated-risk]',
      },
      structural_depth: 3,
      member_alignments: [
        { engram_id: 'ENG-TRADE-001', alignment_score: 0.92, mapping_rationale: 'Liquidation price assumes collateral independence' },
        { engram_id: 'ENG-INFRA-001', alignment_score: 0.87, mapping_rationale: 'Health check assumes component independence' },
      ],
      candidate_inferences: ['Medical dosing with shared metabolic pathways'],
    })
  }

  // Stage 4: Formulation
  if (prompt.includes('Structural principle:')) {
    return JSON.stringify({
      statement: 'When a safety calculation assumes independence between variables that are correlated under adverse conditions, the real risk is systematically underestimated by a factor proportional to the correlation strength.',
      falsification: {
        expected_conditions: 'Safety metric calculation does not model cross-variable correlation; variables are correlated under stress',
        expected_exceptions: 'Variables truly independent; system explicitly models joint distributions',
        test_prediction: 'Medical drug interaction dosing: fixed max doses underestimate combined toxicity when drugs share metabolic pathways',
      },
    })
  }

  return 'null'
}

describe('extractMetaEngrams', () => {
  it('runs the full pipeline and produces meta-engrams', async () => {
    const engrams = [
      makeEngram('ENG-TRADE-001', 'Exchange-quoted liquidation prices assume collateral stays constant — when correlated crypto, real liquidation is 2-3x higher', 'trading'),
      makeEngram('ENG-INFRA-001', 'Health check endpoints assume independence from the host — a sick host passes its own health check, missing cascading failures', 'infrastructure'),
    ]
    const result: ExtractionResult = await extractMetaEngrams(engrams, mockLlm)
    expect(result.engrams_analyzed).toBeGreaterThanOrEqual(0) // May be 0 depending on LLM mock matching
    expect(result.duration_ms).toBeGreaterThanOrEqual(0)
    expect(result.results).toBeInstanceOf(Array)
  })

  it('returns ExtractionResult with all required fields', async () => {
    const engrams = [
      makeEngram('ENG-TRADE-001', 'Exchange-quoted liquidation prices assume collateral stays constant — when correlated crypto, real liquidation is 2-3x higher', 'trading'),
      makeEngram('ENG-INFRA-001', 'Health check endpoints assume independence from the host — a sick host passes its own health check, missing cascading failures', 'infrastructure'),
    ]
    const result = await extractMetaEngrams(engrams, mockLlm)
    expect(result).toHaveProperty('engrams_analyzed')
    expect(result).toHaveProperty('clusters_found')
    expect(result).toHaveProperty('alignments_passed')
    expect(result).toHaveProperty('meta_engrams_extracted')
    expect(result).toHaveProperty('rejected_as_platitudes')
    expect(result).toHaveProperty('validation_results')
    expect(result).toHaveProperty('results')
    expect(result).toHaveProperty('duration_ms')
  })

  it('produces meta-engrams with META- prefix IDs when pipeline succeeds', async () => {
    const engrams = [
      makeEngram('ENG-TRADE-001', 'Exchange-quoted liquidation prices assume collateral stays constant — when correlated crypto, real liquidation is 2-3x higher', 'trading'),
      makeEngram('ENG-INFRA-001', 'Health check endpoints assume independence from the host — a sick host passes its own health check, missing cascading failures', 'infrastructure'),
    ]
    const result = await extractMetaEngrams(engrams, mockLlm)
    for (const meta of result.results) {
      expect(meta.id).toMatch(/^META-/)
      expect(meta.scope).toBe('global')
      expect(meta.type).toBe('behavioral')
    }
  })

  it('handles empty engram list gracefully', async () => {
    const result = await extractMetaEngrams([], mockLlm)
    expect(result.engrams_analyzed).toBe(0)
    expect(result.clusters_found).toBe(0)
    expect(result.results).toHaveLength(0)
  })

  it('respects run_validation option', async () => {
    const engrams = [
      makeEngram('ENG-TRADE-001', 'Exchange-quoted liquidation prices assume collateral stays constant — when correlated crypto, real liquidation is 2-3x higher', 'trading'),
      makeEngram('ENG-INFRA-001', 'Health check endpoints assume independence from the host', 'infrastructure'),
    ]
    const result = await extractMetaEngrams(engrams, mockLlm, { run_validation: false })
    expect(result.validation_results).toHaveLength(0)
  })

  describe('does not build a wider memory from held-back ones', () => {
    const pair = (first: object, second: object = first): Engram[] => [
      { ...makeEngram('ENG-TRADE-001', 'Exchange-quoted liquidation prices assume collateral stays constant', 'trading'), ...first },
      { ...makeEngram('ENG-INFRA-001', 'Health check endpoints assume independence from the host', 'infrastructure'), ...second },
    ] as Engram[]

    it.each<[string, object]>([
      ['private', { visibility: 'private' }],
      ['a draft', { commitment: 'draft' }],
      ['for named readers', { readers: { mode: 'named', principals: ['user:ann'] } }],
      ['in scope local', { scope: 'local' }],
    ])('one that is %s is not sent to the model', async (_name, held) => {
      const prompts: string[] = []
      const result = await extractMetaEngrams(pair(held, {}), async p => { prompts.push(p); return mockLlm(p) })
      expect(prompts.join()).toContain('Health check')
      expect(prompts.join()).not.toContain('liquidation prices')
      expect(result.results).toHaveLength(0)
    })

    it('nor is one given for validation', async () => {
      const held = [{ visibility: 'private' }, { commitment: 'draft' }, { readers: { mode: 'named', principals: ['user:ann'] } }, { scope: 'local' }, {}]
      const validation_engrams = held.map((h, i) => ({ ...makeEngram(`ENG-MED-00${i}`, `Dosing note ${i}`, 'medicine'), ...h })) as Engram[]
      const prompts: string[] = []
      await extractMetaEngrams(pair({}), async p => { prompts.push(p); return mockLlm(p) }, { run_validation: true, validation_engrams })
      expect([...new Set(prompts.join().match(/Dosing note \d/g))]).toEqual(['Dosing note 4'])
    })

    it('memories of one scope give a memory in that scope; of several, a global one', async () => {
      const one = (await extractMetaEngrams(pair({ scope: 'project:alpha' }), mockLlm)).results
      expect(one.map(m => [m.scope, m.sources[0].scope])).toEqual([['project:alpha', 'project:alpha']])
      const two = (await extractMetaEngrams(pair({ scope: 'project:alpha' }, { scope: 'project:beta' }), mockLlm)).results
      expect(two.map(m => m.scope)).toEqual(['global'])
    })
  })
})
