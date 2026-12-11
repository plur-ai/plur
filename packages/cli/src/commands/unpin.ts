/** `plur unpin <id> [--scope <scope>]` — unpin an engram (see pins.ts). */
import type { GlobalFlags } from '../plur.js'
import { deriveFlags, type FlagSpec } from '../lib/parse-flags.js'
import { runPinToggle, FLAG_SPEC as PINS_FLAG_SPEC } from './pins.js'

export const FLAG_SPEC = { scope: PINS_FLAG_SPEC.scope } as const satisfies FlagSpec
export const { FLAGS, FLAGS_WITH_VALUES } = deriveFlags(FLAG_SPEC)

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  await runPinToggle(false, args, flags)
}
