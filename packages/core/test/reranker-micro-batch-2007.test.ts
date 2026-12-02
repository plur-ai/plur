/**
 * #2007: a cross-encoder rerank call must stay bounded in memory whatever the
 * candidates contain. scoreBatch used to tokenize every candidate in one padded
 * batch with no max_length, so one long candidate padded all 50 pairs to the
 * tokenizer's 8192-token ceiling and the process was OOM-killed at tens of GB.
 *
 * The transformers stack is a stub: nothing touches the network. The stub
 * tokenizer records what each call asked for; the stub model returns, for each
 * row, a score that identifies the document in that row, so the test can check
 * that scores come back in input order.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const calls = vi.hoisted(() => ({
  tokenizer: [] as Array<{ pairs: number; opts: Record<string, unknown> }>,
}))

vi.mock('../src/embedders/transformers-base.js', () => ({
  importTransformers: async () => ({
    AutoTokenizer: {
      from_pretrained: async () => (text: string | string[], opts: Record<string, unknown> = {}) => {
        const docs = (Array.isArray(opts.text_pair) ? opts.text_pair : [opts.text_pair]) as string[]
        const queries = Array.isArray(text) ? text : [text]
        calls.tokenizer.push({ pairs: queries.length, opts })
        // Hand the documents through so the stub model can score each row.
        return { docs }
      },
    },
    AutoModelForSequenceClassification: {
      from_pretrained: async () => async (inputs: { docs: string[] }) => ({
        // Score = the number in the document text ("doc 17" -> 17); one label per row.
        logits: { data: Float32Array.from(inputs.docs.map((d) => Number(d.split(' ')[1]))), dims: [inputs.docs.length, 1] },
      }),
    },
  }),
  resolveLoadCacheDir: async () => null,
  envOf: () => null,
  weightsFileFor: () => 'model_quantized.onnx',
  refuseMissingModelOffline: async () => {},
  localOnlyOptions: () => ({}),
  verifyPinnedModel: async () => async () => {},
  pinnedLoadOptions: () => ({}),
  disposeQuietly: async () => {},
}))

import { makeTransformersCrossEncoder, _resetCrossEncoderCaches } from '../src/rerankers/transformers-cross-encoder.js'

beforeEach(() => {
  _resetCrossEncoderCaches()
  calls.tokenizer = []
})

describe('cross-encoder scoreBatch is bounded in memory (#2007)', () => {
  it('scores 50 candidates in micro-batches of at most 8 pairs, each capped at 1024 tokens, in input order', async () => {
    const adapter = makeTransformersCrossEncoder('stub', 'stub/model-2007')
    // Vary the lengths so a length-sorting implementation would reorder them.
    const documents = Array.from({ length: 50 }, (_, i) => `doc ${i} ${'word '.repeat((i * 37) % 50)}`)

    const scores = await adapter.scoreBatch('the query', documents)

    expect(calls.tokenizer.length).toBeGreaterThan(0)
    for (const call of calls.tokenizer) {
      expect(call.pairs).toBeLessThanOrEqual(8)
      expect(typeof call.opts.max_length).toBe('number')
      expect(call.opts.max_length as number).toBeLessThanOrEqual(1024)
      expect(call.opts.truncation).toBe(true)
    }
    // Every candidate tokenized exactly once.
    expect(calls.tokenizer.reduce((n, c) => n + c.pairs, 0)).toBe(50)
    expect(scores).toEqual(Array.from({ length: 50 }, (_, i) => i))
  })

  it('returns [] for no documents and one score for score()', async () => {
    const adapter = makeTransformersCrossEncoder('stub', 'stub/model-2007-single')
    expect(await adapter.scoreBatch('q', [])).toEqual([])
    expect(await adapter.score('q', 'doc 5')).toBe(5)
  })
})
