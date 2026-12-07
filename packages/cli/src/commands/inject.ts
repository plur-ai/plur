import { takeRequester } from '../lib/requester.js'
import { extensionFields, extensionLines } from '../lib/extension-output.js'
import { hintsOption, takeHint } from '../lib/hints.js'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, outputInfo, exit } from '../output.js'
import { folderReadContext } from '../lib/folder-gate.js'
import { resultHasPins } from '../lib/pin-marker.js'

// Note: the supersedes rule assumes the consumer has PLUR MCP tools available
// (plur_learn). Consumers without MCP tooling can opt out via
// --no-with-default-protocol.
export const DEFAULT_PROTOCOL = `## Learning Protocol
Each response must end with a 🧠 I learned block recording reusable insights, unless the response is [ACK] or pure tool output.
---
🧠 I learned:
- <insight (min 10 chars)>
- <insight>
---
Supersedes rule: if this 🧠 corrects a previous engram, call: plur_learn(statement="...", supersedes=["ENG-xxx"], source="<bot_name>")
Skip the block only when truly nothing new was discovered.`

/**
 * Flags this command accepts. Declaring them turns on the argv check, so a
 * flag inject cannot honour (`--domain`: MCP `plur_inject` takes no domain
 * either) is refused rather than silently ignored.
 */
export const FLAGS_WITH_VALUES = ['--as', '--roles', '--budget', '--scope', '--hint']

export const FLAGS = ['--budget', '--scope', '--hint', '--no-with-default-protocol', '--no-pins', '--as', '--roles']

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const plur = createPlur(flags)

  let task = ''
  // Unset: core uses config.yaml `injection_budget` (default 4,000).
  let budget: number | undefined
  let scope: string | undefined
  const hints: Record<string, unknown> = {}
  let withProtocol = true
  // --no-pins: leave the pinned engrams out, for an adapter whose context
  // already holds them (Hermes, once per context — #2001).
  let includePinned = true

  let i = 0
  while (i < args.length) {
    const arg = args[i]
    if (arg === '--budget' && i + 1 < args.length) { budget = parseInt(args[++i], 10); i++ }
    else if ((arg === '--as' || arg === '--roles') && i + 1 < args.length) i += 2
    else if (arg === '--scope' && i + 1 < args.length) { scope = args[++i]; i++ }
    else if (arg === '--hint') { takeHint(args[++i], hints); i++ }
    else if (arg === '--no-with-default-protocol') { withProtocol = false; i++ }
    else if (arg === '--no-pins') { includePinned = false; i++ }
    // `--` ends flag parsing: the next token is the task, verbatim, even when
    // it starts with `-`.
    else if (arg === '--') { if (!task && i + 1 < args.length) task = args[i + 1]; break }
    else if (!task) { task = arg; i++ }
    else { i++ }
  }

  if (!task) {
    exit(1, 'Usage: plur inject <task> [--budget <n>] [--scope <scope>] [--no-pins] [--hint key=value] [--no-with-default-protocol]')
  }

  // Same semantics as MCP plur_inject / plur_inject_hybrid: `scope` filters
  // engram selection, and on the hybrid path it is the remote leg's dialing
  // context. Without --scope, the folder's scope is the dialing context, by
  // the same rule as MCP plur_inject_hybrid. `dial_session`, not `session_id`:
  // the internal key is never recorded as a session. The keyword path
  // (--fast) never dials. An undecided folder (the owner at a
  // terminal, unscoped) contacts no store.
  const { session: dial_session, remote } = folderReadContext(plur, scope)
  const result = flags.fast
    ? await plur.inject(task, { budget, scope, include_pinned: includePinned, requester: takeRequester(args), ...hintsOption(hints) })
    : await plur.injectHybrid(task, { budget, scope, dial_session, remote, include_pinned: includePinned, requester: takeRequester(args), ...hintsOption(hints) })

  let directives = result.directives || ''
  if (withProtocol) {
    directives = directives ? `${directives}\n\n${DEFAULT_PROTOCOL}` : DEFAULT_PROTOCOL
  }

  if (shouldOutputJson(flags)) {
    outputJson({
      directives,
      constraints: result.constraints,
      consider: result.consider,
      count: result.count,
      tokens_used: result.tokens_used,
      // The memories in this block; a rating names one of them, and this
      // block by its injection_id (plur feedback ... --injection-id).
      injected_ids: result.injected_ids,
      ...extensionFields(result),
      ...(result.count === 0 && result.warnings ? { warnings: result.warnings } : {}),
      // Whether this block holds a pin that loads whatever the task is (#2001, #1941): an
      // adapter that sends pins once per context records a delivery only then.
      pins_delivered: includePinned && resultHasPins(result),
      // Pinned engrams the budget dropped. Absent when none were.
      ...(result.omitted_pinned?.length ? { omitted_pinned: result.omitted_pinned } : {}),
      // What the server leg did on this call. The keyword path (--fast) never
      // dials.
      remote: result.remote ?? { state: 'not_dialed', hosts: [] },
      results_complete: result.results_complete ?? true,
      ...(result.mode ? { mode: result.mode } : {}),
      // W8: per-injection relevance signals (unified mode only), for the gate study.
      ...(result.relevance ? { relevance: result.relevance } : {}),
      ...(result.degraded_reason ? { degraded_reason: result.degraded_reason } : {}),
      ...((result.mode === 'hybrid-degraded' || result.degraded_reason) && result.embedder_error ? { embedder_error: result.embedder_error } : {}),
    })
  } else {
    // CONSTRAINTS FIRST — matches @plur-ai/mcp and @plur-ai/dsh. Consumers
    // truncate head-first, so prohibitions must lead. See memory-section.ts.
    if (result.constraints) {
      outputText('## CONSTRAINTS')
      outputText(result.constraints)
    }
    if (directives) {
      outputText('## DIRECTIVES')
      outputText(directives)
    }
    if (result.consider) {
      outputText('## ALSO CONSIDER')
      outputText(result.consider)
    }
    if (result.count === 0) for (const line of result.warnings ?? []) outputInfo(line, flags)
    for (const line of extensionLines(result.extensions)) outputInfo(line, flags)
    outputInfo(`\nInjected ${result.count} engrams (${result.tokens_used} tokens)`, flags)
    // Say what was pinned and did not fit. A pin the user set and the budget
    // dropped is the case where silence costs most — they believe a standing
    // rule is loaded.
    if (result.omitted_pinned?.length) {
      outputInfo(
        `${result.omitted_pinned.length} pinned engram(s) did NOT fit: `
        + result.omitted_pinned.map(o => `${o.id} (${o.cost}t, ${o.reason})`).join(', '),
        flags,
      )
    }
  }
}
