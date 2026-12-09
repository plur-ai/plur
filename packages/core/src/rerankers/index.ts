/** Reranker factory (`PLUR_RERANKER=bge-reranker-v2-m3 | ms-marco-minilm-l6 | off`; defaults to `off`). */
import { logger } from '../logger.js'
import { makeBgeRerankerV2M3Adapter, makeMsMarcoMiniLmL6Adapter } from './transformers-cross-encoder.js'
import type { RerankerAdapter } from './types.js'

export type { RerankerAdapter } from './types.js'
export { modelCacheFolder } from '../embedders/transformers-base.js'

/** Supported rerankers: `bge-reranker-v2-m3` (568M multilingual), `ms-marco-minilm-l6` (22.7M English), or `off`. */
export const RERANKER_NAMES = ['bge-reranker-v2-m3', 'ms-marco-minilm-l6', 'off'] as const
export type RerankerName = typeof RERANKER_NAMES[number]

/** Default reranker when `PLUR_RERANKER` is unset (opt-in due to latency/memory). */
export const DEFAULT_RERANKER: RerankerName = 'off'

/** Sentinel name used by the off adapter. */
const OFF_NAME = 'off'

/** Singleton cache so two callers asking for the same name share the loaded model. */
const adapterCache = new Map<RerankerName, RerankerAdapter>()

/** Reset cached adapters. Test-only. */
export function _resetRerankerCache(): void {
  adapterCache.clear()
}

/** Seed the adapter cache with a stub (test-only). */
export function _setCachedReranker(name: RerankerName, adapter: RerankerAdapter): void {
  adapterCache.set(name, adapter)
}

// Runtime status tracker: recall falls back to RRF on error so recall always returns; this exposes non-engagement to doctor/MCP.

/** `corrupt-cache` (truncated/unparseable download → purge & retry) or `unavailable` (network/setup). */
export type RerankerFailureKind = 'corrupt-cache' | 'unavailable'

/** Snapshot of what the rerank stage did in this process. */
export interface RerankerRuntimeStatus {
  /** Rerank calls that engaged (cross-encoder actually scored) this process. */
  engaged_count: number
  /** Rerank calls that failed and fell back to RRF order this process. */
  failure_count: number
  lastError: string | null
  lastErrorKind: RerankerFailureKind | null
  /** Adapter name of the last failure. */
  lastFailedReranker: string | null
}

const cleanStatus = (): RerankerRuntimeStatus => ({
  engaged_count: 0,
  failure_count: 0,
  lastError: null,
  lastErrorKind: null,
  lastFailedReranker: null,
})

let runtimeStatus = cleanStatus()

/** Inspect reranker runtime state without forcing a load. Used by plur_doctor and the MCP recall path. */
export function rerankerStatus(): RerankerRuntimeStatus {
  return { ...runtimeStatus }
}

/** Record a successful cross-encoder engagement. */
export function recordRerankerEngaged(): void {
  runtimeStatus.engaged_count += 1
}

/** Record a rerank failure; `firstFailure` is true when the error message changed so callers warn once. */
export function recordRerankerFailure(
  name: string,
  message: string,
): { kind: RerankerFailureKind; firstFailure: boolean } {
  const firstFailure = runtimeStatus.lastError !== message
  const kind = classifyRerankerFailure(message)
  runtimeStatus.failure_count += 1
  runtimeStatus.lastError = message
  runtimeStatus.lastErrorKind = kind
  runtimeStatus.lastFailedReranker = name
  return { kind, firstFailure }
}

/** Reset the runtime tracker — doctor retry and tests. */
export function resetRerankerStatus(): void {
  runtimeStatus = cleanStatus()
}

/** Indicators of a damaged on-disk model cache (anything else classifies as `unavailable`). */
const CORRUPT_RE = /protobuf parsing failed|corrupt|truncat|unexpected end of (?:file|data|input)|invalid model/i

/** Classify a reranker failure message: corrupt-cache vs unavailable. */
export function classifyRerankerFailure(message: string): RerankerFailureKind {
  return CORRUPT_RE.test(message) ? 'corrupt-cache' : 'unavailable'
}

/** No-op sentinel adapter; `isRerankerOff()` lets recall skip scoring entirely. */
const OFF_ADAPTER: RerankerAdapter = {
  name: OFF_NAME,
  modelId: '<off>',
  async score(): Promise<number> { return 0 },
  async scoreBatch(_q, docs): Promise<number[]> { return docs.map(() => 0) },
}

/** Returns true if the given adapter is the no-op "off" sentinel. */
export function isRerankerOff(adapter: RerankerAdapter): boolean {
  return adapter.name === OFF_NAME
}

/** Build (and cache) the adapter for a given name. Throws on unknown names. */
export function getReranker(name?: RerankerName): RerankerAdapter {
  const resolved = name ?? resolveRerankerName()
  if (!RERANKER_NAMES.includes(resolved)) {
    throw new Error(`Unknown reranker "${resolved}". Known: ${RERANKER_NAMES.join(', ')}`)
  }
  let adapter = adapterCache.get(resolved)
  if (!adapter) {
    adapter = build(resolved)
    adapterCache.set(resolved, adapter)
  }
  return adapter
}

function build(name: RerankerName): RerankerAdapter {
  switch (name) {
    case 'bge-reranker-v2-m3':  return makeBgeRerankerV2M3Adapter()
    case 'ms-marco-minilm-l6':  return makeMsMarcoMiniLmL6Adapter()
    case 'off':                 return OFF_ADAPTER
    default: {
      const _exhaustive: never = name
      throw new Error(`Unhandled reranker name: ${String(_exhaustive)}`)
    }
  }
}

/** Resolve `PLUR_RERANKER` (defaults to `off`; warns once and falls back to default on unknown values). */
let warnedUnknown = false
export function resolveRerankerName(env: NodeJS.ProcessEnv = process.env): RerankerName {
  const raw = env.PLUR_RERANKER?.trim()
  if (!raw) return DEFAULT_RERANKER
  if (RERANKER_NAMES.includes(raw as RerankerName)) return raw as RerankerName
  if (!warnedUnknown) {
    logger.warning(
      `[rerankers] PLUR_RERANKER="${raw}" not recognised. Falling back to "${DEFAULT_RERANKER}". Known: ${RERANKER_NAMES.join(', ')}`,
    )
    warnedUnknown = true
  }
  return DEFAULT_RERANKER
}

/** Reset the unknown-env-var warning latch. Test-only. */
export function _resetResolveWarnings(): void {
  warnedUnknown = false
}
