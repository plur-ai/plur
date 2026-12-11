/**
 * Refuse a flag the command does not understand, and a flag without its value:
 * silently skipping one can turn e.g. `--dry-run` into a real install, or drop
 * provenance flags. The dispatcher checks every non-hook command against the
 * `FLAG_SPEC` it exports.
 */

import { deriveFlags, editDistance, GLOBAL_FLAGS, type FlagSpec } from './lib/parse-flags.js'

/** What a command accepts, derived from its declarative `FLAG_SPEC`. */
export function flagsOf(_command: string, mod: { FLAG_SPEC?: FlagSpec }): { flags: string[]; values: string[] } {
  if (!mod.FLAG_SPEC) return { flags: [], values: [] }
  const derived = deriveFlags(mod.FLAG_SPEC)
  return { flags: derived.FLAGS, values: derived.FLAGS_WITH_VALUES }
}

/** A secret can begin with a dash. */
const SECRETS = ['--token', '--llm-api-key']

/**
 * The known flag closest to what was typed, when one is close enough to be
 * worth suggesting (e.g. `--licence` for `--license`).
 */
function nearest(flag: string, known: string[]): string | undefined {
  let best: string | undefined
  let bestScore = Infinity
  for (const candidate of known) {
    const d = editDistance(flag, candidate)
    if (d < bestScore) { bestScore = d; best = candidate }
  }
  // Two edits on a short flag is already a stretch; beyond that a suggestion
  // is noise that sends people down the wrong path.
  return bestScore <= 2 ? best : undefined
}

/**
 * Check the arguments a command was given against the flags it declares.
 *
 * Returns a message to print, or undefined when everything is recognised.
 * Everything after a bare `--` is left alone: that is the conventional marker
 * for "stop interpreting, these are values".
 */
export function unknownFlagMessage(
  args: string[],
  declared: string[],
  takesValue: string[] = [],
  command?: string,
): string | undefined {
  const help = command ? `\nRun \`plur ${command} --help\` for its options.` : ''
  const known = [...declared, ...GLOBAL_FLAGS]
  const offenders: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') break
    // Short flags count too. A negative number is a value, not a flag, so a
    // digit after the dash is left alone.
    if (!/^-{1,2}[A-Za-z]/.test(arg)) continue
    if (!known.includes(arg)) { offenders.push(arg); continue }

    // A flag that needs a value must have one: otherwise `--scope --type x`
    // would store the literal "--type" as the scope, and a trailing `--type`
    // would be dropped in silence.
    if (takesValue.includes(arg)) {
      const next = args[i + 1]
      if (next === undefined || (SECRETS.includes(arg) ? /^--[A-Za-z]/ : /^-{1,2}[A-Za-z]/).test(next)) {
        return `${arg} needs a value, but the next argument was ${next ?? '(nothing)'}.${help}`
      }
      i++
    }
  }
  if (!offenders.length) return undefined

  const lines = offenders.map(f => {
    const near = nearest(f, known)
    return near ? `  ${f}  — did you mean ${near}?` : `  ${f}`
  })
  const label = offenders.length === 1 ? 'flag' : 'flags'
  return `Unrecognised ${label}:\n${lines.join('\n')}\n\n`
    + `Accepted here: ${declared.join(', ') || '(none beyond the global flags)'}\n`
    + `Global: ${GLOBAL_FLAGS.join(', ')}${help}`
}
