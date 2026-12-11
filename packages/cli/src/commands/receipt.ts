import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText } from '../output.js'
import type { Receipt } from '@plur-ai/core'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {
  days: { flag: '--days', kind: 'string' },
  session: { flag: '--session', kind: 'string' },
} as const satisfies FlagSpec

const n = (x: number) => x.toLocaleString('en-US')
const pct = (x: number) => `${Math.round(x * 100)}%`

/** What each extension did, in counts, and the line it adds itself. */
function extensionLines(r: Receipt, notes: Record<string, string>): string[] {
  const lines = [
    ...Object.entries(r.extensions ?? {}).map(([name, a]) =>
      `    ${name}: ${Object.entries(a).filter(([, count]) => count > 0).map(([what, count]) => `${what} ${n(count)}`).join(', ')}`),
    ...Object.entries(notes).map(([name, note]) => `    ${name} says: ${note}`),
  ]
  return lines.length > 0 ? ['', '  EXTENSIONS', ...lines] : []
}

/**
 * Human-readable memory receipt; every line is a counted fact, with no monetary or
 * token-savings figure (not measurable here). Leads with DELIVERY (times a taught
 * memory reached the model). Activation rate is a store-health signal, not a success
 * score: it is roughly injection_budget ÷ store_size.
 */
export function renderReceipt(r: Receipt, notes: Record<string, string> = {}): string {
  const L: string[] = []
  L.push('Your Memory Receipt')
  L.push('===================')

  if (r.coverage.source === 'none') {
    L.push('')
    if (r.window.windowed) {
      L.push(`  No retrievals in the last ${r.window.requested_days} days.`)
      L.push('  Try a wider window, or run a few sessions and check back.')
    } else {
      L.push('  No data yet.')
      L.push('')
      L.push('  PLUR records a retrieval each time it selects engrams for a query.')
      L.push('  Run a few sessions and check back.')
    }
    L.push('')
    L.push(`  Engrams stored: ${n(r.stored.total)}`)
    L.push(...extensionLines(r, notes))
    return L.join('\n')
  }

  const windowLabel = r.window.windowed
    ? `last ${r.window.requested_days} days`
    : `${r.window.from} .. ${r.window.to}`
  L.push(`  ${windowLabel}  (${n(r.window.sessions)} sessions)`)
  L.push('')

  // ---- Lead: what memory delivered ----
  // Keep the two pair figures (taught / pack) adjacent so they read as parallel
  // counts, not as "distinct engrams" plus extra.
  L.push(`  ${n(r.retrieved.taught_pairs)} times a memory you taught PLUR`)
  L.push('  was put in front of the model.')
  if (r.retrieved.pack_pairs > 0) {
    L.push(`  (plus ${n(r.retrieved.pack_pairs)} times an installed-pack memory)`)
  }
  L.push('')
  L.push(`  across ${n(r.retrieved.retrievals)} retrievals in ${n(r.window.sessions)} sessions`)
  L.push(`  drawing on ${n(r.retrieved.engrams)} distinct engrams`)
  if (r.external_retrieved > 0) {
    L.push(`  (+ ${n(r.external_retrieved)} retrievals from team stores, not counted here)`)
  }

  // ---- Reuse (stored-only population; suppressed when nothing live) ----
  if (r.retrieved.engrams > 0) {
    L.push('')
    L.push('  REUSE  (per engram retrieved and still stored)')
    L.push(`    median                        ${n(r.reuse.median).padStart(8)}x`)
    L.push(`    mean                          ${r.reuse.mean.toFixed(1).padStart(8)}x`)
    L.push(`    most-reused                   ${n(r.reuse.max).padStart(8)}x`)
    const live = r.reuse.top.filter(t => !t.retired).slice(0, 5)
    if (live.length > 0) {
      L.push('')
      L.push('  MOST-RELIED-ON')
      for (const t of live) {
        L.push(`    ${(n(t.count) + 'x').padStart(5)}  ${t.statement ?? t.id}`)
      }
    }
  }

  // ---- Store health (activation rate lives here, framed as coverage) ----
  // Numbers lead in a fixed-width column so variable-length labels below can't
  // knock them out of alignment.
  const row = (count: number, label: string) => `    ${n(count).padStart(8)}   ${label}`
  // "never" is unverifiable: logging began at complete_from, so we report only
  // what we can observe — retrievals since that date.
  const dormantLabel = r.window.windowed
    ? `not retrieved in the last ${r.window.requested_days} days (${pct(1 - r.retrieved.activation_rate)})`
    : `not retrieved since ${r.coverage.complete_from} (${pct(1 - r.retrieved.activation_rate)})`
  L.push('')
  L.push('  STORE HEALTH')
  L.push(row(r.stored.total, `engrams stored (you: ${n(r.stored.own)}, packs: ${n(r.stored.pack)})`))
  L.push(row(r.retrieved.engrams, `retrieved at least once (${pct(r.retrieved.activation_rate)} of store)`))
  L.push(row(r.dormant.never_retrieved, dormantLabel))
  if (r.dormant.unavailable_but_retrieved > 0) {
    L.push(row(r.dormant.unavailable_but_retrieved, 'retrieved but since removed'))
  }
  L.push('    Over a short logging window a low rate is expected, not a fault —')
  L.push('    memory is meant to be selective, and much of the store predates')
  L.push('    logging. A large dormant tail is a prompt to prune, and to keep teaching.')

  L.push(...extensionLines(r, notes))

  // ---- Provenance / coverage caveats ----
  L.push('')
  L.push(`  Counted from retrievals recorded since ${r.coverage.complete_from}.`)
  L.push('  Anything before that date is not included.')
  if (r.coverage.session_id_coverage < 1) {
    L.push(`  Session ID present on ${pct(r.coverage.session_id_coverage)} of retrievals; the rest`)
    L.push('  are counted as separate anonymous sessions, which can inflate the')
    L.push('  session and pair counts.')
  }
  return L.join('\n')
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC, { rejectFlagAsValue: false })
  if (parsed.errorFlag === '--days') throw new Error('--days requires a whole number of days (1 or more)')
  if (parsed.errorFlag === '--session') throw new Error('--session requires a session id')
  let days: number | undefined
  if (parsed.values.days !== undefined) {
    const raw = Number(parsed.values.days)
    if (!Number.isFinite(raw) || raw < 1) {
      throw new Error('--days requires a whole number of days (1 or more)')
    }
    days = Math.floor(raw)
  }

  const session_id = parsed.values.session
  if (session_id !== undefined && !session_id) throw new Error('--session requires a session id')

  const plur = createPlur(flags)
  const receipt = await plur.receipt({ ...(days ? { days } : {}), ...(session_id ? { session_id } : {}) })
  const notes = await plur.extensionReceiptSections(session_id ? { session_id } : {})

  if (shouldOutputJson(flags)) {
    outputJson({ ...receipt, ...(Object.keys(notes).length > 0 ? { extension_notes: notes } : {}) })
  } else {
    outputText(renderReceipt(receipt, notes))
  }
}
