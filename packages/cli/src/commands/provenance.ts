import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, exit } from '../output.js'
import { summariseProvenance, renderProvenanceSummary } from '@plur-ai/core'
import { deriveFlags, parseFlags, type FlagSpec } from '../lib/parse-flags.js'

/**
 * Where a memory came from.
 *
 * Follows `plur receipt`: readable prose by default, `--json` for machines, and
 * never a blank where something was simply not recorded. A blank reads as zero;
 * an explicit "not recorded" reads as the truth.
 */
/** Flags this command accepts. */
export const FLAG_SPEC = {
  record: { flag: '--record', kind: 'boolean' },
  write: { flag: '--write', kind: 'boolean' },
} as const satisfies FlagSpec

export const { FLAGS, FLAGS_WITH_VALUES } = deriveFlags(FLAG_SPEC)

/** Trim to a length in CHARACTERS, so an emoji is never cut in half. */
function clip(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  const query = parsed.positionals[0]
  // --json is the repo-wide "machine output" flag. --record asks for the
  // JSON-LD document itself, which is a different thing.
  const wantsRecord = parsed.values.record
  const write = parsed.values.write

  /** Report a failure the way the caller asked, and exit non-zero. */
  const fail = (message: string, extra: Record<string, unknown> = {}): never => {
    if (shouldOutputJson(flags)) outputJson({ found: false, error: message, ...extra })
    else outputText(message)
    process.exit(1)
  }

  if (!query) {
    outputText(
      'Usage: plur provenance <id-or-search> [--json] [--record] [--write]\n\n' +
      '  Shows where a memory came from: who asserted it, whether a person\n' +
      '  stated it or a model worked it out, when, what it came from, and\n' +
      '  whether you may reuse it.\n\n' +
      '  --json    machine-readable output\n' +
      '  --record  the provenance record itself, as JSON-LD\n' +
      '  --write   also save the record, and print where it went',
    )
    process.exit(2)
  }

  const plur = createPlur(flags)

  // An identifier, or words from the statement. Nobody remembers identifiers.
  let id = /^(ENG|ABS|META)-/.test(query) ? query : undefined
  let alternatives: Array<{ id: string; statement: string }> = []
  let matchCount = 0
  let matched: string | undefined
  if (!id) {
    // Ask for more than we list, so the count reported is the true one.
    // remote:false: the engram whose provenance we can show is one in our own
    // store, so the phrase is not sent to every configured host — and a remote
    // top hit would only fail `provenanceFor` below.
    const matches = await plur.recall(query, { limit: 25, remote: false, include_replaced: true })
    if (!matches.length) {
      fail(`Nothing matched "${clip(query, 200)}". Try different words, or pass an exact id.`, { query: clip(query, 200) })
    }
    id = matches[0].id
    matchCount = matches.length
    matched = matches[0].statement
    alternatives = matches.slice(1, 4).map((m: { id: string; statement: string }) =>
      ({ id: m.id, statement: clip(m.statement, 70) }))
  }

  const record = await plur.provenanceFor(id, { mode: 'portable' })
  if (!record) {
    const held = (await plur.quarantinedEngrams()).find(q => q.id === id)
    if (held) fail(`${id} is quarantined: its record in ${held.file} is not valid (${held.reason}). It is kept in the file and not read.`, { engram_id: id, quarantined: held.reason })
    fail(`No engram with id ${clip(id, 200)}.`, { engram_id: clip(id, 200) })
  }

  const summary = summariseProvenance(record as any)
  const saved = write ? await plur.writeProvenance(id) : undefined
  // The story of this memory: the sessions that saved it, and what its
  // history records since. Ids and event names only.
  const engram = await plur.rowForChange(id)
  const sessions = [...new Set(((engram as { sources?: Array<{ session_id?: unknown }> } | null)?.sources ?? [])
    .map(s => s?.session_id).filter((s): s is string => typeof s === 'string' && s.length > 0))]
  let history: Array<{ event: string; at: string }> = []
  try {
    // getEngramHistory, not the raw log: it withholds history in remote-only
    // folders and includes a team engram's old-form ids.
    history = plur.getEngramHistory(id).map(e => ({ event: e.event, at: e.timestamp }))
  } catch { /* no readable history: reported as an empty list */ }

  if (shouldOutputJson(flags) || wantsRecord) {
    // Structured values, never the padded display lines. A consumer must not
    // have to split on whitespace to recover a licence.
    outputJson({
      found: true,
      engram_id: id,
      ...summary.fields,
      ...(matchCount > 1 ? { match_count: matchCount, matched, other_matches: alternatives } : {}),
      sessions,
      history,
      not_recorded: summary.missing,
      complete: summary.complete,
      ...(wantsRecord ? { record } : {}),
      ...(saved ? { saved_to: saved } : {}),
    })
    return
  }

  const lines = [renderProvenanceSummary(summary)]
  lines.push('')
  lines.push(`  Saved in session: ${sessions.length > 0 ? sessions.join(', ') : 'not recorded'}`)
  lines.push(`  History: ${history.length === 0 ? 'no events recorded' : history.map(h => `${h.event} ${h.at}`).join('; ')}`)
  if (matchCount > 1) {
    lines.push('')
    // Name the one that was picked. Quoting only the rejected candidates lets a
    // reader assume the right memory was found when it was not.
    lines.push(`  ${matchCount} engrams matched "${query}". This one:`)
    lines.push(`    ${id}  ${clip(String(matched ?? ''), 70)}`)
    lines.push('  Others:')
    for (const alt of alternatives) lines.push(`    ${alt.id}  ${alt.statement}`)
    const hidden = matchCount - 1 - alternatives.length
    if (hidden > 0) lines.push(`    … and ${hidden} more not shown`)
  }
  if (saved) {
    lines.push('')
    lines.push(`  Record saved to ${saved}`)
  }
  outputText(lines.join('\n'))
}
