import { flushAfterFailedSync, RemoteOnlyWriteError, SyncJoinNeededError, type IndexSyncError } from '@plur-ai/core'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, outputInfo } from '../output.js'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {
  full: { flag: '--full', kind: 'boolean' },
  // --reembed: doctor and older messages name it beside --full, which does the work.
  reembed: { flag: '--reembed', kind: 'boolean' },
  join: { flag: '--join', kind: 'boolean' },
  freshHistory: { flag: '--fresh-history', kind: 'boolean' },
  removeNotes: { flag: '--remove-notes', kind: 'boolean' },
} as const satisfies FlagSpec

/**
 * `plur sync [remote] [--full] [--join]` — git pull/push, then an incremental
 * syncFromYaml (default) or, with --full, a drop-and-rebuild of the derived
 * index from YAML (the source of truth; use after embedder upgrades, schema
 * migrations, or a suspect index).
 * `--join <remote>`: take over the history of a store another machine already
 * keeps there, and add this machine's memories to it.
 * `--fresh-history` (shared remote only): accepted, and not needed: a shared
 * remote gets no local history. It was: push one clean commit instead of a
 * history that holds private memories; the old history stays on a local branch.
 * `--remove-notes` (shared remote only): take your session notes, which versions
 * before 0.25 sent, out of the repository.
 * Then retries queued team writes (the outbox), like MCP `plur_sync`; a failed
 * flush is reported, never swallowed, and does not fail the sync. A failed git
 * step still sends the queue, then fails the command.
 */
export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const plur = createPlur(flags)
  const parsed = parseFlags(args, FLAG_SPEC)
  const remote = parsed.positionals[0]
  const { full, join, freshHistory, removeNotes } = parsed.values

  let result: Awaited<ReturnType<typeof plur.sync>>
  try {
    result = await plur.sync(remote, { full, freshHistory, removeNotes, ...(join ? { join, progress: process.stderr.isTTY === true && !flags.quiet } : {}) })
  } catch (err) {
    // A refused sync is not a failed git step: nothing else runs.
    throw err instanceof RemoteOnlyWriteError || err instanceof SyncJoinNeededError ? err : await flushAfterFailedSync(err, plur)
  }
  // Block on any background PGLite work so the CLI returns a quiescent state.
  if (typeof (plur as { waitForIndex?: () => Promise<void> }).waitForIndex === 'function') {
    await (plur as { waitForIndex: () => Promise<void> }).waitForIndex()
  }
  // The background index/reembed chain swallows its own rejection
  // (waitForIndex resolves either way) — read the recorded failure so a
  // broken index doesn't report "Sync: ok".
  const indexError =
    typeof (plur as { lastIndexError?: () => IndexSyncError | null }).lastIndexError === 'function'
      ? (plur as { lastIndexError: () => IndexSyncError | null }).lastIndexError()
      : null

  // Flush after the repository sync, same order as MCP plur_sync.
  let outbox: { flushed: number; skipped: number; held: number; pending: number; warnings: string[] } | undefined
  let outboxError: string | undefined
  try {
    const flushed = await plur.flushOutbox()
    // `skipped` is an open circuit breaker: nothing was attempted, the writes
    // are still queued, and the reason is in the warnings. `held` (needs_action
    // entries backed off) must be reported too: a flush that held every entry
    // back did nothing else.
    const held = flushed.held ?? 0
    if (flushed.flushed > 0 || flushed.failed > 0 || flushed.deferred > 0 || flushed.skipped > 0 || held > 0) {
      outbox = {
        flushed: flushed.flushed,
        skipped: flushed.skipped,
        held,
        pending: await plur.outboxCount(),
        warnings: flushed.expired_warnings,
      }
    }
  } catch (err) {
    outboxError = (err as Error).message
  }

  if (shouldOutputJson(flags)) {
    outputJson({
      ...result,
      full,
      ...(indexError ? { index_error: indexError } : {}),
      ...(outbox ? { outbox } : {}),
      ...(outboxError ? { outbox_error: outboxError } : {}),
    })
  } else {
    // Status/confirmation lines are suppressed by --quiet…
    outputInfo(`Sync: ${result.action}${full ? ' (full reindex)' : ''}`, flags)
    if (result.message) outputInfo(`  ${result.message}`, flags)
    if (result.notice) outputText(`  ${result.notice}`)
    if (result.files_changed > 0) outputInfo(`  Files changed: ${result.files_changed}`, flags)
    if (full) outputInfo('  Index rebuilt from YAML.', flags)
    if (indexError) {
      // …but a failed index pass is an outcome-differs warning — never suppressed.
      outputText(`  Warning: index ${indexError.op} failed — ${indexError.message}`)
      outputText("  YAML is still the source of truth. Run 'plur sync --full' to rebuild the index.")
    }
    if (outbox) {
      if (outbox.flushed > 0) outputInfo(`  Outbox: ${outbox.flushed} queued write(s) delivered.`, flags)
      // Undelivered writes are an outcome that differs from "synced" — never suppressed.
      if (outbox.held > 0) {
        outputText(`  Outbox: ${outbox.held} write(s) held back — the store refused them in a way retrying cannot fix (retried once a day). Run 'plur outbox' for the reason and what to do.`)
      }
      if (outbox.pending > 0) {
        outputText(`  Outbox: ${outbox.pending} write(s) still queued — the remote store is unreachable or refused them. Run 'plur outbox' for details.`)
      }
      for (const w of outbox.warnings) outputText(`    ${w}`)
    }
    if (outboxError) {
      outputText(`  Warning: outbox flush failed — ${outboxError}. Queued writes were NOT pushed and stay queued.`)
    }
  }
}
