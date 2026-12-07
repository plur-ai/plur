import { namedStore } from '@plur-ai/core'
import { hintsOption, takeHint } from '../lib/hints.js'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputInfo, outputText, outputError, exit } from '../output.js'

/**
 * Flags this command accepts: anything else is refused rather than silently
 * dropped. `--store` names the store holding the engram; `--scope` is its older
 * name. `--source auto` marks a rating nobody gave by hand: it moves ranking,
 * not commitment.
 */
export const FLAGS_WITH_VALUES = ['--store', '--scope', '--source', '--batch', '--injection-id', '--hint', '--payload']

export const FLAGS = ['--store', '--scope', '--source', '--batch', '--injection-id', '--hint', '--payload']

const USAGE = 'Usage: plur feedback <id> <positive|negative|neutral> [--store primary|<remote scope>] [--source auto] [--injection-id <id>] [--payload <json>] [--hint key=value]\n' +
  '       plur feedback --batch \'[{"id":"ENG-1","signal":"positive","store":"primary"}]\' [--store <store>] [--source auto] [--injection-id <id>]'

const VALID_SIGNALS = ['positive', 'negative', 'neutral'] as const
type Signal = (typeof VALID_SIGNALS)[number]

const STORE_FLAGS = ['--store', '--scope', '--source', '--injection-id']
interface Named { store?: string; source?: 'auto'; injectionId?: string }
/** One of STORE_FLAGS and its value, into `into`. */
function take(flag: string, value: string | undefined, into: Named): void {
  if (value === undefined || value.trim() === '' || /^--[A-Za-z]/.test(value)) exit(1, `${flag} requires a value\n${USAGE}`)
  if (flag === '--injection-id') into.injectionId = value
  else if (flag === '--source') {
    if (value !== 'auto' && value !== 'explicit') exit(1, `--source is auto or explicit\n${USAGE}`)
    into.source = value === 'auto' ? 'auto' : undefined
  } else {
    if (into.store !== undefined && into.store !== value) exit(1, `--store and --scope name two different stores. Pass --store only.\n${USAGE}`)
    into.store = value
  }
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const plur = createPlur(flags)

  // Batch mode: plur feedback --batch '[{"id":"ENG-1","signal":"positive"},...]' [--scope <scope>]
  //
  // `--scope` applies to every item that does not carry its own `scope`, so a
  // batch can rate a local engram whose id also exists on a team store.
  const batchIdx = args.indexOf('--batch')
  if (batchIdx >= 0 && batchIdx + 1 < args.length) {
    const batchJson = args[batchIdx + 1]
    const batch: Named = {}
    for (let j = 0; j < args.length; j++) {
      if (j === batchIdx || j === batchIdx + 1) continue
      if (STORE_FLAGS.includes(args[j])) { take(args[j], args[j + 1], batch); j++; continue }
      exit(1, `Unexpected argument "${args[j]}" with --batch.\n${USAGE}`)
    }
    let items: Array<{ id: string; signal: string; store?: string; scope?: string; injection_id?: string }>
    try {
      items = JSON.parse(batchJson)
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
        const own = namedStore(item, 'plur feedback')
        const itemScope = typeof own === 'string' && own.trim() !== '' ? own : batch.store
        const { warnings } = await plur.feedback(item.id, item.signal as Signal, { ...batch, store: itemScope, injectionId: item.injection_id ?? batch.injectionId })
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
  let id = ''
  let signal = ''
  // `--injection-id`: the recall or injection this rating is about.
  const named: Named = {}
  // For extensions: what else is known about the outcome, and the caller's hints.
  let payload: unknown
  const hints: Record<string, unknown> = {}

  let i = 0
  while (i < args.length) {
    const arg = args[i]
    if (arg === '--hint') { takeHint(args[++i], hints); i++ }
    else if (arg === '--payload') {
      try { payload = JSON.parse(args[++i] ?? '') } catch { exit(1, `--payload needs JSON\n${USAGE}`) }
      i++
    }
    else if (STORE_FLAGS.includes(arg)) { take(arg, args[i + 1], named); i += 2 }
    else if (!id) { id = arg; i++ }
    else if (!signal) { signal = arg; i++ }
    else exit(1, `Unexpected argument "${arg}".\n${USAGE}`)
  }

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
