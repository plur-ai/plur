/**
 * Process-scoped constants and AsyncLocalStorage handles shared between
 * `class Plur` (index.ts) and its extracted method modules (`plur/*`,
 * `injection/*`). Kept in a leaf module so method modules need only
 * `import type { Plur } from '../index.js'`.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Plur } from '../index.js'
import type { DegradedReason } from '../types.js'
import type { ClientRuntime } from './helpers.js'

/** The calling client for the current request, per instance (#1470). */
export const clientRuntimeAls = new AsyncLocalStorage<{ plur: Plur; runtime: ClientRuntime } | undefined>()

/** The extension whose write through PLUR is in progress, if any. */
export const extensionWriterAls = new AsyncLocalStorage<string>()

/** Set while the owner's release of a held draft is written: extensions are told, not asked. */
export const ownerReviewAls = new AsyncLocalStorage<true>()

/** Why a hybrid recall or injection answered without its semantic leg. */
export const DEGRADED_MESSAGES: Record<DegradedReason, string> = {
  embedding_model_missing: 'the embedding model is not downloaded yet — keyword results only. Run `plur doctor` once to download it (~133 MB).',
  semantic_deadline: 'semantic search did not finish within the recall deadline — keyword results only',
  reranker_deadline: 'the reranker did not finish within the recall deadline — results are in fusion order',
  store_embeddings_incomplete: 'the store has not stored a vector for every memory yet — meaning search ran in process over all candidates (complete, slower); the backfill has been started',
}

/** How long past the deadline to wait for a remote leg that is already settling. */
export const REMOTE_SETTLE_GRACE_MS = 100

/** One operator log line per process for a degraded injectHybrid. */
export const injectDegradedState = { logged: false }
