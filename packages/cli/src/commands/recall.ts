import { serveMarkFields, serveMarkText } from '@plur-ai/core'
import { WARM_REMOTE_RECALL_TIMEOUT_MS } from '@plur-ai/core'
import { takeRequester } from '../lib/requester.js'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, exit } from '../output.js'
import { folderReadContext } from '../lib/folder-gate.js'
import { extensionFields, extensionLines } from '../lib/extension-output.js'
import { hintsOption, takeHint } from '../lib/hints.js'

/**
 * Flags this command accepts.
 *
 * `--scope`, `--domain` and `--tags` (any of them) are passed to core recall
 * as filters. `--type` is not declared: core recall has no filter for it, so
 * the argv check refuses it instead of ignoring it.
 */
export const FLAGS_WITH_VALUES = ['--as', '--roles', '--limit', '--scope', '--domain', '--tags', '--hint']

export const FLAGS = ['--limit', '--scope', '--domain', '--tags', '--hint', '--include-replaced', '--as', '--roles']

/**
 * Whether this process has already asked for a remote recall. The
 * first one gets the warm-up budget plur_session_start uses: on a cold client
 * it missed the normal budget while the next calls answered in about 1 s.
 * Later calls pass no budget and get core's default.
 * `PLUR_REMOTE_RECALL_TIMEOUT_MS` still wins over both, in core.
 */
let warmUpSpent = false

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const plur = createPlur(flags)

  let query = ''
  let limit = 10
  let scope: string | undefined
  let domain: string | undefined
  let tags: string[] | undefined
  const hints: Record<string, unknown> = {}
  let include_replaced = false

  let i = 0
  while (i < args.length) {
    const arg = args[i]
    if (arg === '--limit' && i + 1 < args.length) { limit = parseInt(args[++i], 10); i++ }
    else if ((arg === '--as' || arg === '--roles') && i + 1 < args.length) i += 2
    else if (arg === '--scope' && i + 1 < args.length) { scope = args[++i]; i++ }
    else if (arg === '--domain' && i + 1 < args.length) { domain = args[++i]; i++ }
    else if (arg === '--tags' && i + 1 < args.length) { tags = args[++i].split(',').map(t => t.trim()).filter(Boolean); i++ }
    else if (arg === '--hint') { takeHint(args[++i], hints); i++ }
    else if (arg === '--include-replaced') { include_replaced = true; i++ }
    // `--` ends flag parsing: the next token is the query, verbatim, even when
    // it starts with `-`.
    else if (arg === '--') { if (!query && i + 1 < args.length) query = args[i + 1]; break }
    else if (!query) { query = arg; i++ }
    else { i++ }
  }

  if (!query) {
    exit(1, 'Usage: plur recall <query> [--limit <n>] [--scope <scope>] [--domain <prefix>] [--tags a,b] [--include-replaced] [--hint key=value]')
  }

  // An explicit scope is also the remote leg's dialing context. Without one,
  // the folder's scope is, by the same rule as MCP. An undecided
  // folder (the owner at a terminal, unscoped) contacts no store.
  const { session, remote } = folderReadContext(plur, scope)
  // A call that contacts no store does not use up the warm-up.
  const remote_timeout_ms = remote !== false && !warmUpSpent ? WARM_REMOTE_RECALL_TIMEOUT_MS : undefined
  if (remote !== false) warmUpSpent = true
  // The *WithMeta forms: same results, plus what the server leg did on this
  // call and whether the results are complete.
  const meta = flags.fast
    ? await plur.recallWithMeta(query, { limit, scope, domain, tags, session, remote, remote_timeout_ms, include_replaced, trigger: 'cli', requester: takeRequester(args), ...hintsOption(hints) })
    : await plur.recallHybridWithMeta(query, { limit, scope, domain, tags, session, remote, remote_timeout_ms, include_replaced, trigger: 'cli', requester: takeRequester(args), ...hintsOption(hints) })
  // recallHybrid() slices to the limit; recall() does not.
  const engrams = flags.fast ? meta.engrams : meta.engrams.slice(0, limit ?? 20)
  const hybrid = meta as { mode?: string; degraded_reason?: string; embedderError?: string | null }
  const report = {
    remote: meta.remote ?? { state: 'not_dialed' as const, hosts: [] },
    results_complete: meta.results_complete ?? true,
    // Which leg is missing and why (hybrid only).
    ...(hybrid.mode ? { mode: hybrid.mode } : {}),
    ...(hybrid.degraded_reason ? { degraded_reason: hybrid.degraded_reason } : {}),
    ...((hybrid.mode === 'hybrid-degraded' || hybrid.degraded_reason) && hybrid.embedderError ? { embedder_error: hybrid.embedderError } : {}),
  }
  const fromExtensions = extensionFields(meta)
  // An incomplete answer is never presented as a plain "no results": say what
  // is missing, by cause (stderr, so piped text output stays the results only).
  const remoteMissing = report.remote.state !== 'ok' && report.remote.state !== 'not_dialed'
  const incompleteNote = report.results_complete ? null
    : meta.local_complete === false
      ? 'Note: the local search did not finish within the recall deadline — results are incomplete; retrying is fine.'
      : hybrid.degraded_reason && hybrid.embedderError
        ? `Note: ${hybrid.embedderError}`
        : remoteMissing
          ? `Note: the team store did not answer this call (${report.remote.state}) — results may be missing team engrams.`
          : 'Note: results are incomplete.'

  // The note goes to stderr in both output modes: stdout stays the results
  // (JSON consumers parse stdout only), and a person or a log still sees why.
  if (incompleteNote) process.stderr.write(`${incompleteNote}\n`)

  // What extensions returned, one line each (stderr, beside the results).
  if (!shouldOutputJson(flags)) for (const line of extensionLines(meta.extensions)) process.stderr.write(`${line}\n`)

  if (engrams.length === 0) {
    const held = /^(ENG|ABS|META)-/.test(query) ? (await plur.quarantinedEngrams()).find(q => q.id === query) : undefined
    if (held) process.stderr.write(`${query} is quarantined: its record in ${held.file} is not valid (${held.reason}).\n`)
    if (shouldOutputJson(flags)) {
      outputJson({ results: [], count: 0, ...report, ...fromExtensions })
    } else {
      outputText(report.results_complete ? 'No results found.' : 'No results found — the search was incomplete.')
    }
    exit(2)
  }

  if (shouldOutputJson(flags)) {
    outputJson({
      results: engrams.map(e => ({
        // The id `plur learn` returned: a team row keeps its store prefix, so it
        // never shares an id with a local engram, and `plur forget` / feedback /
        // pin route it to its store.
        id: e.id,
        statement: e.statement,
        scope: e.scope,
        type: e.type,
        domain: e.domain ?? null,
        strength: e.activation.retrieval_strength,
        ...serveMarkFields(e),
      })),
      count: engrams.length,
      ...report,
      ...fromExtensions,
    })
  } else {
    engrams.forEach((e, idx) => {
      outputText(`${idx + 1}. [${e.id}] ${e.statement}${serveMarkText(e)}`)
      outputText(`   Scope: ${e.scope} | Type: ${e.type}${e.domain ? ` | Domain: ${e.domain}` : ''} | Strength: ${e.activation.retrieval_strength.toFixed(3)}`)
    })
  }
}
