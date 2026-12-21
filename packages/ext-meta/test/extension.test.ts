import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Plur, type Engram } from '@plur-ai/core'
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
})
