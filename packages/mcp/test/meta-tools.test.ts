import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur } from '@plur-ai/core'
import type { Engram } from '@plur-ai/core'
import { plurMetaExtension } from '@plur-ai/ext-meta'
import { getToolDefinitions } from '../src/tools.js'

/**
 * A meta-engram as the extraction pipeline persists it: written once by the run
 * that produced it, never re-learned, so write_count is 1 against a single
 * source entry and the recurrence/version/episode counters are all at their
 * freshly-stored values.
 */
function makeMeta(id: string, statement: string, overrides: Partial<Engram> = {}): Engram {
  return {
    id,
    version: 2, status: 'active', consolidated: false, type: 'behavioral',
    scope: 'global', visibility: 'private', statement,
    domain: 'meta', tags: ['meta-engram'],
    activation: { retrieval_strength: 0.7, storage_strength: 1, frequency: 0, last_accessed: '2026-03-29' },
    feedback_signals: { positive: 0, negative: 0, neutral: 0 },
    knowledge_anchors: [], associations: [], derivation_count: 1,
    pack: null, abstract: null, derived_from: null, polarity: null,
    write_count: 1, injection_count: 0,
    sources: [{ scope: 'global', session_id: null, stored_at: '2026-03-29T00:00:00.000Z' }],
    recurrence_count: 0,
    engram_version: 1,
    episode_ids: [],
    ...overrides,
  }
}

describe('MCP meta-engram tool integration', () => {
  let tempDir: string
  let plur: Plur
  let tools: ReturnType<typeof getToolDefinitions>

  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.find(t => t.name === name)
    if (!tool) throw new Error(`Unknown tool: ${name}`)
    return tool.handler(args, plur)
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'plur-mcp-meta-'))
    plur = new Plur({ path: tempDir })
    tools = getToolDefinitions('full')
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('saveMetaEngrams persists to store and list() retrieves them', async () => {
    const meta = makeMeta('META-test-principle', 'Test meta-engram principle', {
      derivation_count: 2,
      structured_data: {
        meta: {
          structure: { goal_type: 'test', constraint_type: 'test', outcome_type: 'test', template: '[test] + [test] -> [test]' },
          evidence: [
            { engram_id: 'ENG-1', domain: 'a', mapping_rationale: 'test', alignment_score: 0.9 },
            { engram_id: 'ENG-2', domain: 'b', mapping_rationale: 'test', alignment_score: 0.8 },
          ],
          domain_coverage: { validated: ['a', 'b'], failed: [], predicted: [] },
          falsification: { expected_conditions: 'test', expected_exceptions: 'test' },
          confidence: { evidence_count: 2, domain_count: 2, structural_depth: 2, validation_ratio: 0, composite: 0.5 },
          hierarchy: { level: 'mop', parent: null, children: [] },
          pipeline_version: '1.0.0',
        },
      },
    })

    // Save via Plur class (same path the MCP handler uses)
    const { saved, skipped } = await plur.saveMetaEngrams([meta])
    expect(saved).toBe(1)
    expect(skipped).toBe(0)

    // Retrieve via list — same as plur_meta_engrams tool does
    const all = await plur.list()
    const metas = all.filter(e => e.id.startsWith('META-'))
    expect(metas).toHaveLength(1)
    expect(metas[0].id).toBe('META-test-principle')
    expect(metas[0].structured_data?.meta).toBeTruthy()

    // Save again — should skip duplicate
    const { saved: saved2, skipped: skipped2 } = await plur.saveMetaEngrams([meta])
    expect(saved2).toBe(0)
    expect(skipped2).toBe(1)
  })

  it('plur_meta_engrams tool lists saved meta-engrams', async () => {
    const meta = makeMeta('META-tool-list-test', 'Tool list test meta-engram', {
      structured_data: {
        meta: {
          structure: { goal_type: 'test', constraint_type: 'test', outcome_type: 'test', template: '[x] + [y] -> [z]' },
          evidence: [{ engram_id: 'ENG-1', domain: 'a', mapping_rationale: 'test', alignment_score: 0.9 }],
          domain_coverage: { validated: ['a'], failed: [], predicted: [] },
          falsification: { expected_conditions: 'test', expected_exceptions: 'test' },
          confidence: { evidence_count: 1, domain_count: 1, structural_depth: 1, validation_ratio: 0, composite: 0.4 },
          hierarchy: { level: 'mop', parent: null, children: [] },
          pipeline_version: '1.0.0',
        },
      },
    })

    await plur.saveMetaEngrams([meta])

    const result = await callTool('plur_meta_list', {}) as any
    expect(result.count).toBe(1)
    expect(result.total_meta_engrams).toBe(1)
    expect(result.results[0].id).toBe('META-tool-list-test')
    expect(result.results[0].template).toBe('[x] + [y] -> [z]')
  })

  it('list() returns both regular and meta engrams', async () => {
    await plur.learn('Regular engram test')

    // No structured_data.meta — this test only exercises list() mixing ENG- and META- ids.
    const meta = makeMeta('META-mixed-test', 'Meta mixed test')
    await plur.saveMetaEngrams([meta])

    const all = await plur.list()
    expect(all.length).toBe(2)
    expect(all.some(e => e.id.startsWith('ENG-'))).toBe(true)
    expect(all.some(e => e.id.startsWith('META-'))).toBe(true)
  })
})

describe('#2086: MCP meta tools read the field the plur-meta extension writes', () => {
  let tempDir: string
  afterEach(() => { vi.restoreAllMocks(); rmSync(tempDir, { recursive: true, force: true }) })

  it('plur_meta_list and plur_meta_validate use the slot once the extension has written it', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'plur-mcp-meta-slot-'))
    const noMatch = JSON.stringify({ prediction_held: false, matching_engram_id: null, alignment_score: 0, rationale: 'no match' })
    const plur = new Plur({
      path: tempDir,
      autoDiscover: false,
      extensionLlm: async () => noMatch,
      extensions: [{ extension: plurMetaExtension, permissions: ['memory-text', 'write-memories', 'model-calls', 'operations'] }],
    })
    await plur.ready()
    const tools = getToolDefinitions('full')
    const call = (name: string, args: Record<string, unknown>) => tools.find(t => t.name === name)!.handler(args, plur)

    await plur.saveMetaEngrams([makeMeta('META-legacy-slot', 'Check invariants before irreversible transitions', {
      derivation_count: 2,
      structured_data: { meta: {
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
      } },
    })])
    for (const d of ['cooking', 'gardening', 'music']) {
      await plur.learn(`A tip about ${d} that has nothing to do with safety checks or invariants`, { scope: 'global', domain: d })
    }
    // Two failed domains through the extension: the result lives in its slot.
    let viaExtension: Record<string, unknown> = {}
    for (const d of ['cooking', 'gardening']) {
      viaExtension = await plur.callExtension('plur-meta', 'validate', { meta_engram_id: 'META-legacy-slot', test_domain: d }) as Record<string, unknown>
    }

    const listed = await call('plur_meta_list', {}) as { results: Array<{ id: string; confidence: number }> }
    expect(listed.results.find(r => r.id === 'META-legacy-slot')?.confidence).toBe(viaExtension.updated_confidence)

    const prompts: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url: any, init: any) => {
      prompts.push(String(init?.body ?? ''))
      return new Response(JSON.stringify({ choices: [{ message: { content: noMatch } }] }), { status: 200 })
    })
    const validated = await call('plur_meta_validate', {
      meta_engram_id: 'META-legacy-slot', test_domain: 'music', llm_base_url: 'http://127.0.0.1:11434/v1', llm_api_key: 'k',
    }) as Record<string, unknown>
    expect(prompts).toHaveLength(1)
    // The third failed domain counts on top of the two in the slot, so it retires.
    expect(validated.retired).toBe(true)
    expect(validated.updated_confidence).not.toBe(0.65)
    expect((await plur.list()).some(e => e.id === 'META-legacy-slot')).toBe(false)
  })
})
