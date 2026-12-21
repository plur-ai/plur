/**
 * The slice of `@plur-ai/core` this plugin depends on.
 *
 * Declared structurally so tests can supply a plain object without a store on
 * disk, but every signature here MUST match the real `Plur` class. An invented
 * contract type-checks fine and then fails silently at runtime against the real
 * engine — `test/conformance.test.ts` instantiates the real `Plur` and asserts
 * it satisfies this interface, so drift is caught by CI rather than by a user.
 *
 * @module
 */
import type { InjectionLike } from './memory-section.js'


/**
 * How a read is scoped.
 *
 * BOTH fields, always. `scope` is core's VISIBILITY filter and passes the
 * entire personal family through; `scopes` is the AUTHORIZATION allow-list,
 * exact membership with no hierarchy expansion. Sending only `scope` lets one
 * project's engrams into another project's system prompt.
 */
export interface ReadScope {
  scope?: string
  scopes?: string[]
  trigger?: 'hook:prompt' | 'hook:session-start' | 'hook:event' | 'tool' | 'cli'
}

/** One engram as the store returns it. */
export interface EngramLike {
  readonly id: string
  readonly statement: string
}

/**
 * Context core accepts on `capture()` — a subset of core's `CaptureContext`.
 *
 * Note what is NOT here: `scope`. Core writes every episode to one timeline per
 * store; episodes are not scoped, and a `scope` field is silently discarded.
 * Carry the originating scope in `tags` instead.
 */
export interface CaptureContextLike {
  agent?: string
  channel?: string
  session_id?: string
  tags?: string[]
}

/** Context accepted alongside a stored statement (a subset of core's `LearnContext`). */
export interface LearnContextLike {
  scope?: string
  domain?: string
  source?: string
  claim_class?: 'inferred'
}

/** The folder map's answer for the calling session (security audit 2026-11-06): its client, or `off` with the words to relay. */
export type MemoryFor = (caller?: {
  id?: string
  session?: { header?: { cwd?: string } }
  header?: { cwd?: string }
}) => Promise<{ off: false; plur?: PlurClient } | { off: true; message: string; notice?: string }>

/** The rating vocabulary core accepts. Note: NOT a number. */
export type FeedbackSignal = 'positive' | 'negative' | 'neutral'

/** Everything the plugin may call on PLUR, matching the real `Plur` signatures. */
export interface PlurClient {
  /**
   * Hybrid (BM25 + embedding) injection. The primary path: returns the same
   * pre-rendered directives/constraints/consider strings that @plur-ai/mcp and
   * @plur-ai/claw render, so every host shows the user the same block.
   */
  injectHybrid?(task: string, options?: ReadScope): Promise<InjectionLike>
  /** BM25-only injection, used when the hybrid path is unavailable. */
  inject?(task: string, options?: ReadScope): Promise<InjectionLike>
  /** Targeted list lookup, backing the `plur_recall` tool. */
  recall?(query: string, options?: ReadScope & { limit?: number }): Promise<readonly EngramLike[]>
  /** Has the user trusted this directory (`plur trust <dir>`)? Synchronous in core. */
  isDirectoryTrusted?(dir: string): boolean
  /** Store one assertion. Positional statement, NOT an options object. */
  learn?(statement: string, context?: LearnContextLike): Promise<unknown>
  /** Retire one engram by id. */
  forget?(id: string, reason?: string, options?: { scope?: string; force?: boolean }): Promise<unknown>
  /** Rate one engram. Takes the signal word, NOT a number. */
  feedback?(id: string, signal: FeedbackSignal, scope?: string): Promise<unknown>
  /**
   * Record an episode summary. Positional summary, NOT an options object, and
   * SYNCHRONOUS in core — it returns the episode, not a promise.
   */
  capture?(summary: string, context?: CaptureContextLike): unknown
  /** Every engram in scope, backing the memory viewer. */
  list?(options?: { scope?: string }): Promise<readonly unknown[]>
  /** Store diagnostics — the viewer shows `storage_root` and `engram_count`. */
  status?(): Promise<{ storage_root?: unknown; engram_count?: unknown }>
}
