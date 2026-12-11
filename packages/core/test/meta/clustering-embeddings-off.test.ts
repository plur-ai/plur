// packages/core/test/meta/clustering-embeddings-off.test.ts
//
// Clustering for meta memories must not call the embedding model when the caller
// says embeddings are switched off. It falls back to comparing the wording.
import { afterEach, describe, expect, it } from 'vitest'
import { clusterByStructure } from '../../src/meta/clustering.js'
import type { RelationalAnalysis } from '../../src/meta/structural-analysis.js'
import { _setCachedEmbedder, resetEmbedder } from '../../src/embeddings.js'

function makeAnalysis(engram_id: string): RelationalAnalysis {
  return {
    engram_id,
    triples: [{
      subject: { role: 'safety-metric', domain_instance: 'test' },
      predicate: 'assumes-independence-of',
      object: { role: 'correlated-variables', domain_instance: 'test' },
      outcome: 'underestimated-risk',
    }],
    goal_context: 'risk assessment',
    is_failure_driven: false,
    domain: 'test',
    polarity: 'do',
  } as RelationalAnalysis
}

afterEach(() => resetEmbedder())

describe('clusterByStructure with embeddings switched off', () => {
  it('never calls the embedding model, and still clusters by wording', async () => {
    let reached = 0
    const vec = () => new Float32Array(384).fill(0.05)
    _setCachedEmbedder({
      name: 'stub', dim: 384, modelId: 'stub/stub', isLoaded: () => true,
      embed: async () => { reached++; return vec() },
      embedBatch: async (texts: string[]) => { reached++; return texts.map(vec) },
    } as never)
    const analyses = [makeAnalysis('ENG-1'), makeAnalysis('ENG-2'), makeAnalysis('ENG-3')]

    // Control: without the switch the stand-in model is used.
    await clusterByStructure(analyses)
    expect(reached).toBeGreaterThan(0)

    reached = 0
    const clusters = await clusterByStructure(analyses, undefined, { embeddings: false })
    expect(reached).toBe(0)
    expect(clusters.length).toBeGreaterThanOrEqual(1)
  })
})
