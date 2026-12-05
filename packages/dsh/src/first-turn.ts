/**
 * Whether the first assembly of an agent waits for recall (#2002).
 *
 * Recall normally runs off the turn path, so the block lands from the second
 * assembly onward. A headless one-turn run (`echo … | dsh --profile headless -`)
 * whose turn makes no tool call has exactly one assembly, so without a wait its
 * memory never reaches the model at all.
 *
 * @module
 */
import type { Config } from './config.js'

/** What the host and process look like, for `auto`. */
export interface RunShape {
  /** A dsh headless run (`dsh --profile headless`): its startup service is present. */
  headless: boolean
  /** Is stdin a terminal? A piped task is not. */
  stdinIsTTY: boolean
}

/**
 * Resolve the configured first-turn policy.
 * @param mode - `injectionFirstTurn` from config.
 * @param shape - how this run was started.
 * @returns `wait` to wait (bounded by `timeoutMs`) on an agent's first assembly, else `skip`.
 */
export function firstTurnMode(mode: Config['injectionFirstTurn'], shape: RunShape): 'wait' | 'skip' {
  if (mode === 'wait' || mode === 'skip') return mode
  return shape.headless || !shape.stdinIsTTY ? 'wait' : 'skip'
}
