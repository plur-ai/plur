import { hintsOption, takeHint } from '../lib/hints.js'
import { deriveFlags, parseFlags, type FlagSpec } from '../lib/parse-flags.js'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputInfo, outputText, outputError, exit } from '../output.js'

/**
 * Flags this command accepts: anything else is refused rather than silently
 * dropped. `--store` names the store holding the engram; `--scope` is its older
 * name. `--source auto` marks a rating nobody gave by hand: it moves ranking,
 * not commitment.
 */
export const FLAG_SPEC = {
  store: { flag: '--store', kind: 'string' },
  scope: { flag: '--scope', kind: 'string' },
  source: { flag: '--source', kind: 'string' },
  batch: { flag: '--batch', kind: 'string' },
  injectionId: { flag: '--injection-id', kind: 'string' },
  hint: { flag: '--hint', kind: 'strings' },
  payload: { flag: '--payload', kind: 'string' },
} as const satisfies FlagSpec

export const { FLAGS, FLAGS_WITH_VALUES } = deriveFlags(FLAG_SPEC)

const USAGE = 'Usage: plur feedback <id> <positive|negative|neutral> [--store primary|<remote scope>] [--source auto] [--injection-id <id>] [--payload <json>] [--hint key=value]\n' +
  '       plur feedback --batch \'[{"id":"ENG-1","signal":"positive","store":"primary"}]\' [--store <store>] [--source auto] [--injection-id <id>]'

const VALID_SIGNALS = ['positive', 'negative', 'neutral'] as const
type Signal = (typeof VALID_SIGNALS)[number]

interface Named { store?: string; source?: 'auto'; injectionId?: string }

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const plur = createPlur(flags)
  const named: Named = {}
  const parsed = parseFlags(args, FLAG_SPEC, {
    onValue: (key, flag, raw) => {
      if (key === 'store' || key === 'scope') {
        if (raw.trim() === '') return `${flag} requires a value\n${USAGE}`
        if (named.store !== undefined && named.store !== raw) return `--store and --scope name two different stores. Pass --store only.\n${USAGE}`
        named.store = raw
      } else if (key === 'injectionId') {
        if (raw.trim() === '') return `${flag} requires a value\n${USAGE}`
        named.injectionId = raw
      } else if (key === 'source') {
        if (raw !== 'auto' && raw !== 'explicit') return `--source is auto or explicit\n${USAGE}`
        named.source = raw === 'auto' ? 'auto' : undefined
      }
    },
  })
  if (parsed.error) {
    const msg = parsed.error.includes('\n') ? parsed.error : `${parsed.errorFlag} requires a value\n${USAGE}`
    exit(1, msg)
  }
  const v = parsed.values

  // Batch mode: plur feedback --batch '[{"id":"ENG-1","signal":"positive"},...]' [--scope <scope>]
  //
  // `--scope` applies to every item that does not carry its own `scope`, so a
  // batch can rate a local engram whose id also exists on a team store.
  if (v.batch !== undefined) {
    if (parsed.positionals.length > 0) exit(1, `Unexpected argument "${parsed.positionals[0]}" with --batch.\n${USAGE}`)
    if (v.hint.length > 0) exit(1, `Unexpected argument "--hint" with --batch.\n${USAGE}`)
    if (v.payload !== undefined) exit(1, `Unexpected argument "--payload" with --batch.\n${USAGE}`)
    let items: Array<{ id: string; signal: string; store?: string; scope?: string; injection_id?: string }>
    try {
      items = JSON.parse(v.batch)
    } catch {
      exit(1, 'Invalid --batch JSON. Expected: [{"id":"ENG-1","signal":"positive","scope":"primary"},...]')
      return
    }

    const results: Array<{ id: string; signal: string; success: boolean; error?: string; scope?: string; warnings?: string[] }> = []
    const summary = { positive: 0, negative: 0, neutral: 0 }
    for (const item of items) {
      if (!(VALID_SIGNALS as readonly string[]).includes(item.signal)) {
        results.push({ id: item.id, signal: item.signal, success: false, error: `Invalid signal: ${item.signal}` })
        continue
      }
      try {
        if (item.store !== undefined && item.scope !== undefined && item.store !== item.scope) {
          throw new TypeError('plur feedback: store and scope name two different stores. Pass store only.')
        }
        const own = item.store ?? item.scope
        const itemScope = typeof own === 'string' && own.trim() !== '' ? own : named.store
        const { warnings } = await plur.feedback(item.id, item.signal as Signal, { ...named, store: itemScope, injectionId: item.injection_id ?? named.injectionId })
        results.push({ id: item.id, signal: item.signal, success: true, ...(itemScope ? { scope: itemScope } : {}), ...(warnings.length > 0 ? { warnings } : {}) })
        summary[item.signal as Signal]++
      } catch (err: any) {
        results.push({ id: item.id, signal: item.signal, success: false, error: err.message })
      }
    }

    // Exit 0 iff every requested feedback was recorded — the rule
    // `plur rescope` follows (success = no item errored), in both output modes.
    const failed = results.filter(r => !r.success)
    if (shouldOutputJson(flags)) {
      outputJson({ mode: 'batch', success: failed.length === 0, results, summary })
    } else {
      outputInfo(`Batch feedback: ${summary.positive} positive, ${summary.negative} negative, ${summary.neutral} neutral`, flags)
      for (const f of failed) outputError(`  failed: ${f.id} (${f.signal}) — ${f.error}`)
    }
    if (failed.length > 0) process.exitCode = 1
    return
  }

  // Single mode: plur feedback <id> <signal> [--scope <scope>]
  //
  // `--scope`: ids are minted per store, so a bare id can name a local engram
  // and an unrelated remote one, and an ambiguous id is refused; the flag picks
  // one. `primary` = the local engram; a remote store's scope = that store's.
  // An extra argument is refused.
  if (parsed.positionals.length > 2) exit(1, `Unexpected argument "${parsed.positionals[2]}".\n${USAGE}`)
  const id = parsed.positionals[0] ?? ''
  const signal = parsed.positionals[1] ?? ''
  let payload: unknown
  if (v.payload !== undefined) {
    try { payload = JSON.parse(v.payload) } catch { exit(1, `--payload needs JSON\n${USAGE}`) }
  }
  const hints: Record<string, unknown> = {}
  for (const h of v.hint) takeHint(h, hints)

  if (!id || !signal) {
    exit(1, USAGE)
  }

  if (!(VALID_SIGNALS as readonly string[]).includes(signal)) {
    exit(1, `Invalid signal: "${signal}". Must be one of: positive, negative, neutral`)
  }

  const { store: scope, injectionId } = named
  const { warnings } = await plur.feedback(id, signal as Signal, { ...named, ...(payload !== undefined ? { payload } : {}), ...hintsOption(hints) })

  if (shouldOutputJson(flags)) {
    outputJson({ id, signal, status: 'recorded', ...(scope ? { scope } : {}), ...(injectionId ? { injection_id: injectionId } : {}), ...(warnings.length > 0 ? { warnings } : {}) })
  } else {
    outputInfo(`Feedback recorded: ${signal} for ${id}${scope ? ` (scope: ${scope})` : ''}`, flags)
    for (const w of warnings) outputText(`  Warning: ${w}`)
  }
}
