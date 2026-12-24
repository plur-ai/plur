import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Plur, type Engram, type LlmFunction } from '@plur-ai/core'
import { plurMetaExtension } from '../src/index.js'

function makeMeta(id: string, statement: string): Engram {
  return {
    id,
    version: 2,
    status: 'active',
    consolidated: false,
    type: 'behavioral',
    scope: 'global',
    visibility: 'private',
    statement,
    domain: 'meta.ops',
    tags: ['meta-engram'],
    activation: { retrieval_strength: 0.7, storage_strength: 1, frequency: 0, last_accessed: '2026-12-20' },
    feedback_signals: { positive: 0, negative: 0, neutral: 0 },
    knowledge_anchors: [],
    associations: [],
    derivation_count: 2,
    pack: null,
    abstract: null,
    derived_from: null,
    polarity: null,
    write_count: 1,
    injection_count: 0,
    sources: [{ scope: 'global', session_id: null, stored_at: '2026-12-20T00:00:00.000Z' }],
    recurrence_count: 0,
    engram_version: 1,
    episode_ids: [],
    structured_data: {
      meta: {
        structure: { goal_type: 'safety', constraint_type: 'timing', outcome_type: 'reliability', template: '[action] + [check] -> [safe]' },
        evidence: [
          { engram_id: 'ENG-1', domain: 'ops', mapping_rationale: 'match', alignment_score: 0.9 },
          { engram_id: 'ENG-2', domain: 'finance', mapping_rationale: 'match', alignment_score: 0.85 },
        ],
        domain_coverage: { validated: ['ops', 'finance'], failed: [], predicted: [] },
        falsification: { expected_conditions: 'high stakes', expected_exceptions: 'trivial' },
        confidence: { evidence_count: 2, domain_count: 2, structural_depth: 2, validation_ratio: 0, composite: 0.65 },
        hierarchy: { level: 'mop', parent: null, children: [] },
        pipeline_version: '1.0.0',
      },
    },
  }
}


const VALIDATE_PROMPT = 'Meta-engram structural principle:'

/** A model stub for every pipeline stage and for validation; it records the prompts it gets. */
function stubModel(prompts: string[]): LlmFunction {
  const triple = (role: string, inst: string) => ({
    goal_context: 'accurate risk assessment',
    triples: [{
      subject: { role: 'safety-metric', domain_instance: inst },
      predicate: 'assumes-independence-of',
      object: { role, domain_instance: inst },
      outcome: 'underestimated-risk',
    }],
  })
  return async (prompt: string) => {
    prompts.push(prompt)
    if (prompt.startsWith(VALIDATE_PROMPT)) {
      const match = /\[(ENG-[^\]]+)\] Fixed maximum drug doses/.exec(prompt)
      return JSON.stringify(match
        ? { prediction_held: true, matching_engram_id: match[1], alignment_score: 0.88, rationale: 'shared metabolic pathways' }
        : { prediction_held: false, matching_engram_id: null, alignment_score: 0, rationale: 'no structural match' })
    }
    if (prompt.includes('extract relational structure')) {
      // Unknown ids: the analysis falls back to the batch order.
      return JSON.stringify([
        { engram_id: 'x-1', ...triple('correlated-variables', 'collateral') },
        { engram_id: 'x-2', ...triple('correlated-variables', 'host-services') },
      ])
    }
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
          { engram_id: 'a', alignment_score: 0.92, mapping_rationale: 'collateral independence' },
          { engram_id: 'b', alignment_score: 0.87, mapping_rationale: 'component independence' },
        ],
        candidate_inferences: ['medical dosing'],
      })
    }
    if (prompt.includes('Structural principle:')) {
      return JSON.stringify({
        statement: 'When a safety calculation assumes independence between variables that are correlated under stress, the real risk is understated in proportion to the correlation.',
        falsification: { expected_conditions: 'correlated under stress', expected_exceptions: 'truly independent', test_prediction: 'drug dosing' },
      })
    }
    return 'null'
  }
}

type Listed = { count: number; results: Array<{ id: string; confidence: number; status: string; validated_domains: string[] }> }

describe('plur-meta extension', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plur-ext-meta-'))
  })

  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
  })

  it('registers with Plur and runs list operation + meta-inventory check', async () => {
    const plur = new Plur({
      path: home,
      autoDiscover: false,
      extensions: [{
        extension: plurMetaExtension,
        permissions: ['memory-text', 'write-memories', 'model-calls', 'operations'],
      }],
    })
    await plur.ready()
    await plur.saveMetaEngrams([makeMeta('META-2026-1220-001', 'Verify invariants before irreversible transitions')])

    const listed = await plur.callExtension('plur-meta', 'list', { min_confidence: 0.5 }) as {
      count: number
      results: Array<{ id: string; confidence: number }>
    }
    expect(listed.count).toBe(1)
    expect(listed.results[0]?.id).toBe('META-2026-1220-001')

    const checks = await plur.extensionChecks()
    expect(checks.some(c => c.extension === 'plur-meta' && c.check === 'meta-inventory' && c.status === 'ok')).toBe(true)
  })
  const permissions = ['memory-text', 'write-memories', 'model-calls', 'operations'] as const
  const withModel = async (prompts: string[]): Promise<Plur> => {
    const plur = new Plur({
      path: home,
      autoDiscover: false,
      extensionLlm: stubModel(prompts),
      extensions: [{ extension: plurMetaExtension, permissions: [...permissions] }],
    })
    await plur.ready()
    return plur
  }
  const validatePrompts = (prompts: string[]) => prompts.filter(p => p.startsWith(VALIDATE_PROMPT))

  it('#2086: validates a meta that extract saved, calling the model and keeping the result in the slot', async () => {
    const prompts: string[] = []
    const plur = await withModel(prompts)
    await plur.learn('Exchange-quoted liquidation prices assume collateral stays constant; with correlated crypto real liquidation is 2-3x higher', { scope: 'global', domain: 'trading' })
    await plur.learn('Health check endpoints assume independence from the host; a sick host passes its own check and misses cascading failures', { scope: 'global', domain: 'infrastructure' })

    const extracted = await plur.callExtension('plur-meta', 'extract', {}) as { saved: number }
    expect(extracted.saved).toBe(1)
    const before = await plur.callExtension('plur-meta', 'list', {}) as Listed
    expect(before.count).toBe(1)
    const metaId = before.results[0]!.id

    await plur.learn('Fixed maximum drug doses assume metabolic independence; shared cytochrome pathways make combined toxicity 2-4x the maximum', { scope: 'global', domain: 'medicine' })
    const validated = await plur.callExtension('plur-meta', 'validate', { meta_engram_id: metaId, test_domain: 'medicine' }) as Record<string, unknown>

    expect(validatePrompts(prompts)).toHaveLength(1)
    expect(validated.rationale).not.toBe('Meta-engram has no meta field')
    expect(validated.prediction_held).toBe(true)

    const after = await plur.callExtension('plur-meta', 'list', {}) as Listed
    const row = after.results.find(r => r.id === metaId)!
    expect(row.validated_domains).toContain('medicine')
    expect(row.confidence).toBe(validated.updated_confidence)
  })

  it('#2086: a legacy META- meta retired by three failed domains shows as retired with the new confidence', async () => {
    const prompts: string[] = []
    const plur = await withModel(prompts)
    await plur.saveMetaEngrams([makeMeta('META-2026-1220-002', 'Check invariants before irreversible transitions')])
    for (const d of ['cooking', 'gardening', 'music']) {
      await plur.learn(`A tip about ${d} that has nothing to do with safety checks or invariants`, { scope: 'global', domain: d })
    }

    let last: Record<string, unknown> = {}
    for (const d of ['cooking', 'gardening', 'music']) {
      last = await plur.callExtension('plur-meta', 'validate', { meta_engram_id: 'META-2026-1220-002', test_domain: d }) as Record<string, unknown>
    }
    expect(validatePrompts(prompts)).toHaveLength(3)
    expect(last.retired).toBe(true)
    expect(typeof last.note).toBe('string')

    const listed = await plur.callExtension('plur-meta', 'list', {}) as Listed
    const row = listed.results.find(r => r.id === 'META-2026-1220-002')!
    expect(row.status).toBe('retired')
    expect(row.confidence).not.toBe(0.65)
    expect(row.confidence).toBe(last.updated_confidence)

    // The extension may write only its own slot: the legacy field is left as it was.
    const [stored] = await plur.getByIds(['META-2026-1220-002'])
    expect((stored!.structured_data as { meta: { confidence: { composite: number } } }).meta.confidence.composite).toBe(0.65)
  })
})
