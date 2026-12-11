import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, exit } from '../output.js'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {
  limit: { flag: '--limit', kind: 'string' },
} as const satisfies FlagSpec

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const plur = createPlur(flags)
  const parsed = parseFlags(args, FLAG_SPEC)
  if (parsed.error) exit(1, parsed.error)

  const query = parsed.positionals[0] ?? ''
  const limit = parsed.values.limit !== undefined ? parseInt(parsed.values.limit, 10) : 20

  const allEpisodes = plur.timeline(query ? { search: query } : undefined)
  const episodes = allEpisodes.slice(0, limit)

  if (shouldOutputJson(flags)) {
    outputJson({ episodes, count: episodes.length })
  } else {
    if (episodes.length === 0) {
      outputText('No episodes found.')
      return
    }
    episodes.forEach(ep => {
      outputText(`[${ep.timestamp}] ${ep.id}: ${ep.summary}`)
    })
  }
}
