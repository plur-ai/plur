/**
 * `plur pin <id> [--scope <scope>]` — the owner pins an engram (see pins.ts).
 * `plur pin` with no id, or `plur pin list|priority|review|audit|apply|undo`,
 * runs the pinned-set commands that 0.24 previews also offered as `plur pins`.
 */
import type { GlobalFlags } from '../plur.js'
import { exit } from '../output.js'
import { deriveFlags, parseFlags } from '../lib/parse-flags.js'
import { runPinToggle, run as runPins, FLAG_SPEC as PINS_FLAG_SPEC } from './pins.js'

export const FLAG_SPEC = PINS_FLAG_SPEC
export const { FLAGS, FLAGS_WITH_VALUES } = deriveFlags(FLAG_SPEC)

const SUBCOMMANDS = new Set(['list', 'priority', 'review', 'audit', 'apply', 'undo'])

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  const [first] = parsed.positionals
  if (first === undefined || SUBCOMMANDS.has(first)) return runPins(args, flags)
  // Pinning one engram takes --scope only, as before the fold.
  const scopeOnly = parseFlags(args, { scope: PINS_FLAG_SPEC.scope })
  if (scopeOnly.unknown.length > 0) exit(1, `Unknown flag for plur pin <id>: ${scopeOnly.unknown[0]}\nUsage: plur pin <id> [--scope <scope>]`)
  await runPinToggle(true, args, flags)
}
