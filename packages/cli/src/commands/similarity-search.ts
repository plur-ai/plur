import { serveMarkFields, serveMarkText } from '@plur-ai/core'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, exit } from '../output.js'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {
  limit: { flag: '--limit', kind: 'string' },
  scope: { flag: '--scope', kind: 'string' },
  includeReplaced: { flag: '--include-replaced', kind: 'boolean' },
} as const satisfies FlagSpec

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const plur = createPlur(flags)
  const parsed = parseFlags(args, FLAG_SPEC)
  if (parsed.error) exit(1, parsed.error)

  const query = parsed.positionals[0] ?? ''
  const limit = parsed.values.limit !== undefined ? parseInt(parsed.values.limit, 10) : 10
  const scope = parsed.values.scope
  const include_replaced = parsed.values.includeReplaced

  if (!query) {
    exit(1, 'Usage: plur similarity-search <query> [--limit <n>] [--scope <scope>] [--include-replaced]')
  }

  const results = await plur.similaritySearch(query, { limit, scope, include_replaced })

  if (results.length === 0) {
    if (shouldOutputJson(flags)) {
      outputJson({ results: [], count: 0 })
    } else {
      outputText('No results found.')
    }
    exit(2)
  }

  if (shouldOutputJson(flags)) {
    outputJson({
      results: results.map(r => ({
        engram_id: r.engram.id,
        statement: r.engram.statement,
        scope: r.engram.scope,
        cosine_score: r.score,
        type: r.engram.type,
        polarity: r.engram.polarity ?? null,
        tags: r.engram.tags ?? [],
        ...serveMarkFields(r.engram),
      })),
      count: results.length,
    })
  } else {
    results.forEach((r, idx) => {
      const preview = r.engram.statement.length > 80
        ? r.engram.statement.slice(0, 77) + '...'
        : r.engram.statement
      outputText(`${idx + 1}. [${r.score.toFixed(4)}] ${preview}${serveMarkText(r.engram)}`)
      outputText(`   ID: ${r.engram.id} | Scope: ${r.engram.scope} | Type: ${r.engram.type}`)
    })
  }
}
