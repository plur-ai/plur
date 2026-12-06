/**
 * Cross-encoder rerankers via @huggingface/transformers — one adapter factory, two models, shared tokenization.
 * Uses AutoTokenizer + AutoModelForSequenceClassification directly for the sentence-pair input. The single raw logit
 * is the score; only ordering matters, so nothing thresholds on it. Lazy-loaded and cached per model id.
 *
 * - bge-reranker-v2-m3: multilingual, MIT, ~568M params, ~300 MB q8; seconds per query — offline/batch tier.
 *   Pinned to the onnx-community mirror (the Xenova mirror needs a Hugging Face login).
 * - ms-marco-minilm-l6: Xenova ONNX of cross-encoder/ms-marco-MiniLM-L-6-v2; English, Apache-2.0, ~23 MB; tens of
 *   milliseconds for 10-50 candidates.
 */
import { modelSessionOptions } from '../embedders/session-options.js'
import type { RerankerAdapter } from './types.js'
import {
  importTransformers, resolveLoadCacheDir, envOf, weightsFileFor, refuseMissingModelOffline, localOnlyOptions,
  verifyPinnedModel, pinnedLoadOptions, disposeQuietly,
} from '../embedders/transformers-base.js'

export const BGE_RERANKER_V2_M3_MODEL_ID = 'onnx-community/bge-reranker-v2-m3-ONNX'
export const MS_MARCO_MINILM_L6_MODEL_ID = 'Xenova/ms-marco-MiniLM-L-6-v2'

type Dtype = 'q8' | 'fp32'

/**
 * Token cap per (query, document) pair (#2007). Without an explicit max_length, truncation falls back to the
 * tokenizer's model_max_length (8192 for bge-reranker-v2-m3), so one long candidate padded a whole call to 8192.
 */
export const RERANK_MAX_TOKENS = 1024
/**
 * Pairs per model call (#2007). With RERANK_MAX_TOKENS this bounds the attention scores of one call to about
 * 8 x 16 heads x 1024^2 x 4 bytes = 0.5 GB, whatever the candidates contain (it was ~36 GB for 50 candidates
 * padded to 3,366 tokens).
 */
export const RERANK_MICRO_BATCH = 8

interface LoadedPipeline {
  tokenizer: {
    (
      text: string | string[],
      opts?: {
        text_pair?: string | string[]
        padding?: boolean
        truncation?: boolean
        max_length?: number
        return_tensor?: boolean
      },
    ): Promise<Record<string, unknown>> | Record<string, unknown>
  }
  model: {
    (inputs: Record<string, unknown>): Promise<{ logits: { data: Float32Array | number[]; dims: number[] } }>
  }
}

/** One in-flight/loaded pipeline per model id — the cache that makes load lazy and shared. */
const pending = new Map<string, Promise<LoadedPipeline>>()

async function loadPipeline(modelId: string, dtype: Dtype): Promise<LoadedPipeline> {
  let p = pending.get(modelId)
  if (!p) {
    p = (async () => {
      // Xet-backed downloads fail in some sandboxes; the classic HTTP path
      // works everywhere transformers.js does.
      process.env.HF_HUB_DISABLE_XET ??= '1'
      const transformers = await importTransformers()
      const { AutoTokenizer, AutoModelForSequenceClassification } = transformers as unknown as {
        AutoTokenizer: { from_pretrained: (id: string, o?: object) => Promise<unknown> }
        AutoModelForSequenceClassification: { from_pretrained: (id: string, o?: object) => Promise<unknown> }
      }
      // The same cache and the same download guard as the embedders: once PLUR is offline (declared, or inferred from a failed
      // connection), a reranker model missing from disk is refused before the
      // library is asked, and one on disk is loaded from disk only.
      const weights = weightsFileFor(dtype)
      const cacheDir = await resolveLoadCacheDir(modelId, weights)
      const env = envOf(transformers)
      if (cacheDir && env) env.cacheDir = cacheDir
      const verifyDownload = await verifyPinnedModel(modelId, cacheDir, 'reranker model')
      await refuseMissingModelOffline(modelId, weights, 'reranker model')
      const offline = { ...pinnedLoadOptions(modelId), ...localOnlyOptions() }
      const [tokenizer, model] = await Promise.all([
        AutoTokenizer.from_pretrained(modelId, offline),
        AutoModelForSequenceClassification.from_pretrained(modelId, { dtype, ...offline, ...modelSessionOptions() }),
      ])
      try {
        await verifyDownload()
      } catch (err) {
        await disposeQuietly(model)
        throw err
      }
      return {
        tokenizer: tokenizer as unknown as LoadedPipeline['tokenizer'],
        model: model as unknown as LoadedPipeline['model'],
      }
    })()
    pending.set(modelId, p)
  }
  return await p
}

/** Release every loaded reranker model; the next call loads it afresh. */
export async function disposeCrossEncoders(): Promise<void> {
  const loading = [...pending.values()]
  pending.clear()
  for (const p of loading) await disposeQuietly((await p.catch(() => null))?.model)
}

/**
 * Drop every cached pipeline so the next score call retries the model load
 * from scratch (e.g. after purging a corrupt HF cache).
 */
export function _resetCrossEncoderCaches(): void {
  pending.clear()
}

/**
 * Build a cross-encoder adapter for `modelId`. `name` is the value reported by
 * `RerankerAdapter.name` and matched by `RERANKER_NAMES`.
 */
export function makeTransformersCrossEncoder(name: string, modelId: string, dtype: Dtype = 'q8'): RerankerAdapter {
  async function scoreBatch(query: string, documents: string[]): Promise<number[]> {
    if (documents.length === 0) return []
    const pipe = await loadPipeline(modelId, dtype)
    const scores: number[] = new Array(documents.length)
    // Micro-batches with an explicit token cap keep one call's memory bounded (#2007): padding pads every pair in a
    // call to its longest one, and attention memory grows with batch x length^2.
    for (let offset = 0; offset < documents.length; offset += RERANK_MICRO_BATCH) {
      const docs = documents.slice(offset, offset + RERANK_MICRO_BATCH)
      const inputs = (await pipe.tokenizer(docs.map(() => query), {
        text_pair: docs,
        padding: true,
        truncation: true,
        max_length: RERANK_MAX_TOKENS,
        return_tensor: true,
      })) as Record<string, unknown>
      const output = await pipe.model(inputs)
      const logits = output.logits
      const data = logits.data instanceof Float32Array ? logits.data : new Float32Array(logits.data)
      // Single-label head: logits are [batch, 1]. Read the first (only) label
      // per row; a multi-label head would still yield a monotone relevance signal
      // from column 0 for these models.
      const numLabels = logits.dims[logits.dims.length - 1] ?? 1
      for (let i = 0; i < docs.length; i++) {
        scores[offset + i] = data[i * numLabels]
      }
    }
    return scores
  }

  async function score(query: string, document: string): Promise<number> {
    const out = await scoreBatch(query, [document])
    return out[0]
  }

  return { name, modelId, score, scoreBatch }
}

export function makeBgeRerankerV2M3Adapter(): RerankerAdapter {
  return makeTransformersCrossEncoder('bge-reranker-v2-m3', BGE_RERANKER_V2_M3_MODEL_ID)
}

export function makeMsMarcoMiniLmL6Adapter(): RerankerAdapter {
  return makeTransformersCrossEncoder('ms-marco-minilm-l6', MS_MARCO_MINILM_L6_MODEL_ID)
}
