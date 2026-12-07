import { disposeEmbeddingGemma } from './embedders/embedding-gemma.js'
import { disposePipelines } from './embedders/transformers-base.js'
import { disposeCrossEncoders } from './rerankers/transformers-cross-encoder.js'

/**
 * Release the embedding and reranking models this process loaded, and their
 * memory. For a host that loads PLUR for a while and goes on without it; a
 * later call loads them again. It does not stop the line macOS may print at
 * exit after a model was used (#904): that comes from the runtime's threads,
 * which outlive the model. See `PLUR_MODEL_THREADS`.
 */
export async function shutdownModels(): Promise<void> {
  await Promise.all([disposePipelines(), disposeEmbeddingGemma(), disposeCrossEncoders()])
}
