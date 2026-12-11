/**
 * `plur outbox` — see what the remote-write queue (`structured_data._outbox` inside
 * engrams in `engrams.yaml`) is holding. Read-only by default; `--flush` mirrors the
 * `plur_outbox` MCP tool. The target URL (a credentialed endpoint) is never printed;
 * `target_scope` identifies the store.
 */
import { confirmOwner, summarizeOutbox, describeNeedsAction, describeHeld, type OwnerTerminalIO, type Plur } from '@plur-ai/core'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, exit } from '../output.js'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {
  flush: { flag: '--flush', kind: 'boolean' },
  includePrivate: { flag: '--include-private', kind: 'boolean' },
  dismiss: { flag: '--dismiss', kind: 'string' },
} as const satisfies FlagSpec

function usage(): never {
  exit(1, [
    'Usage:',
    '  plur outbox             Show team-scoped writes queued for an unreachable store',
    '  plur outbox --flush     Retry them now (including ones marked "needs action")',
    '  plur outbox --flush --include-private',
    '                          Also send queued writes that are marked private. Without it',
    '                          they stay queued: a write marked private, or saved before',
    '                          this version (PLUR cannot tell which), is never sent.',
    '  plur outbox --dismiss <id>',
    '                          For a pending removal the server cannot settle: say that the',
    '                          memory it found is not yours, and leave it there',
    '',
    'Writes to a remote scope queue locally when their store cannot be reached.',
    'They also retry automatically on session start and end, and on `plur sync`.',
    'An entry the store refused in a way retrying cannot fix (its key, its scope or',
    'its content), or with no writable store for its scope, is marked "needs action"',
    'and retried automatically at most once a day. Nothing is ever dropped automatically.',
  ].join('\n'))
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  if (parsed.unknown.includes('--help') || parsed.unknown.includes('-h')) usage()
  if (parsed.errorFlag === '--dismiss') exit(1, 'Usage: plur outbox --dismiss <id>')
  if (parsed.error) exit(1, parsed.error)
  const { flush, includePrivate, dismiss } = parsed.values
  if (dismiss !== undefined) {
    if (!dismiss || dismiss.startsWith('-') || flush) exit(1, 'Usage: plur outbox --dismiss <id>')
    return dismissRemoval(createPlur(flags), dismiss, flags)
  }
  if (includePrivate && !flush) exit(1, '--include-private only applies to `plur outbox --flush`')

  // Read-only unless flushing — a command people run to LOOK at a queue must
  // not be able to modify the store it is reporting on.
  const plur = createPlur(flags, flush ? undefined : { readonly: true })

  // Read before flushing, always. After a successful flush the entries are
  // gone, so reading afterwards would report an empty outbox and say nothing
  // about what just moved — which is the interesting part.
  const entries = await plur.listOutbox()

  const summary = summarizeOutbox(entries)

  if (!flush) {
    if (shouldOutputJson(flags)) {
      outputJson({
        pending: entries.length,
        retrying: summary.retrying,
        needs_action: summary.needs_action,
        ...(summary.needs_action > 0 ? { needs_action_scopes: summary.scopes } : {}),
        ...(summary.held?.length ? { held: summary.held } : {}),
        entries,
      })
      return
    }
    if (entries.length === 0) {
      outputText('Outbox is empty — every team-scoped write has reached its store.')
      return
    }
    outputText(formatOutboxText(entries))
    return
  }

  // Explicit: retries needs_action entries too — the user may just have
  // fixed the cause, and should not wait out the daily back-off.
  const result = await plur.flushOutbox({ force: true, includePrivate })
  const stillPending = await plur.outboxCount()

  if (shouldOutputJson(flags)) {
    outputJson({
      flushed: result.flushed,
      failed: result.failed,
      pending: stillPending,
      ...(result.expired_warnings.length > 0 ? { expired_warnings: result.expired_warnings } : {}),
      attempted: entries,
    })
    return
  }

  if (entries.length === 0) {
    outputText('Outbox is empty — nothing to flush.')
    return
  }
  const lines = [`Flushed ${result.flushed} of ${entries.length}. ${result.failed} still failing.`]
  if (stillPending > 0) {
    lines.push(`${stillPending} write(s) remain queued — the store is still unreachable.`)
  }
  for (const w of result.expired_warnings) lines.push(`  ${w}`)
  outputText(lines.join('\n'))
}

type OutboxEntry = Awaited<ReturnType<ReturnType<typeof createPlur>['listOutbox']>>[number]

/**
 * The text listing. Exported for tests: a piped stdout selects JSON, so text
 * mode is only reachable in-process.
 */
export function formatOutboxText(entries: OutboxEntry[]): string {
  const summary = summarizeOutbox(entries)
  const lines = [
    summary.needs_action > 0
      ? `${entries.length} write(s) queued: ${summary.retrying} will retry, ${summary.needs_action} need action.`
      : `${entries.length} write(s) queued for a remote store that could not be reached.`,
    '',
  ]
  for (const e of entries) {
    const age = e.age_days === 0 ? 'today' : `${e.age_days}d ago`
    lines.push(`  ${e.id}  →  ${e.target_scope}${e.state === 'needs_action' ? '  [needs action]' : ''}`)
    lines.push(`      queued ${age}, ${e.attempt_count} attempt(s)`
      + (e.last_error ? `, last error: ${e.last_error}` : ''))
    if (e.host_cooldown_until) {
      lines.push(`      not attempted${e.last_attempt_at ? ` since ${e.last_attempt_at}` : ''}: its host is cooling down until ${e.host_cooldown_until}`)
    }
    if (e.state === 'needs_action') {
      lines.push(`      ${e.kind === 'move' ? 'not settled' : 'will not deliver'}: ${e.reason}`)
      if (e.next_retry_at) lines.push(`      next automatic retry after ${e.next_retry_at}`)
    } else if (e.reason) {
      lines.push(`      held: ${e.reason}`)
    }
  }
  lines.push('')
  for (const l of describeHeld(summary)) lines.push(l)
  if (summary.needs_action > 0) {
    for (const l of describeNeedsAction(summary)) lines.push(l)
    lines.push('Nothing is dropped automatically.')
  }
  lines.push('Run `plur outbox --flush` to retry now. They also retry on session start and end, and on `plur sync`.')
  return lines.join('\n')
}

/**
 * The owner's word that a server memory with withdrawn text is not theirs.
 * Asked at their terminal, with the server and its text shown; sends nothing
 * but the read that fetches that text.
 */
export async function dismissRemoval(
  plur: Plur, id: string, flags: GlobalFlags, io?: OwnerTerminalIO & { ask?: (question: string) => Promise<string> },
): Promise<void> {
  const pending = await plur.pendingRemoval(id)
  if (!pending) exit(1, `${id} has no removal that waits for a decision (\`plur outbox\` lists them).`)
  const rows = pending.rows.map(r => `  ${r.id}: ${r.statement === undefined ? '(the server did not return its text)' : JSON.stringify(r.statement)}`).join('\n')
  const answer = await confirmOwner({
    what: `Dismissing the removal of ${id}`,
    because: 'only you can say whose memory it is',
    byHand: `Nothing was changed. Run this yourself in a terminal: plur outbox --dismiss ${id}`,
    question: pending.moved
      ? `${pending.server}, ${pending.scope}, has this copy of a move that was interrupted:\n${rows || '  (none found)'}\nKeep it there? Type yes to settle the move: `
      : `${pending.server}, ${pending.scope}, has the text you withdrew here:\n${rows}\nIs it somebody else's, to be left there? Type yes to dismiss the removal: `,
    io,
  })
  if (!answer.confirmed) exit(1, answer.reason === 'refused' ? answer.refusal.message : 'Not confirmed; the removal stays listed.')
  const left = await plur.dismissRemoval(id, { ownerConfirmed: true })
  if (shouldOutputJson(flags)) outputJson({ success: true, id, left_on_server: left })
  else outputText(pending.moved ? 'Settled. Nothing was changed on the server.' : `Dismissed. ${left.join(', ')} stays on ${pending.server}.`)
}
