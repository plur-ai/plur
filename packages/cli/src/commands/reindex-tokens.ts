/**
 * `plur reindex-tokens` — historically re-derived BM25 tokens on core's
 * deprecated PostgresAdapter (removed in 0.26). Local tiers derive tokens per
 * query and need no reindex; external Postgres stores manage their own token
 * backfill.
 */
import type { GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, exit } from '../output.js'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {} as const satisfies FlagSpec

function usage(): never {
  exit(1, [
    'Usage:',
    '  plur reindex-tokens          Report token-reindexing status for local stores',
    '',
    'Built-in PostgresAdapter was removed from @plur-ai/core in 0.26.',
    'Local tiers derive tokens per query and need no reindex.',
  ].join('\n'))
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  if (parsed.unknown.includes('--help') || parsed.unknown.includes('-h')) usage()

  const msg = 'Built-in PostgresAdapter was removed in 0.26. '
    + 'Local tiers derive tokens per query — nothing to reindex.'
  if (shouldOutputJson(flags)) {
    outputJson({ reindexed: 0, applicable: false, reason: 'postgres-adapter-removed' })
  } else {
    outputText(msg)
  }
}
