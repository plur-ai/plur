import { readFileSync, existsSync, unlinkSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { type GlobalFlags } from '../plur.js'
import { createPlur } from '../plur.js'
import { hookFolderPolicy, isWorkingMode, payloadDir } from '../lib/folder-gate.js'
import { endSession, findCheckpoint, hookSessionKey, hookSessionKeys, plurRoot, type FolderPolicy } from '@plur-ai/core'
import { flushOutboxForHook, HOOK_OUTBOX_BUDGET_MS } from '../lib/hook-outbox-flush.js'
import { readHookPayload } from '../lib/stdin.js'

/**
 * plur hook-session-end — Claude Code SessionEnd hook: a conservative safety net
 * for when the agent never calls plur_session_end (the primary close, which also
 * unlinks the checkpoint). With a checkpoint left by hook-learn-check, it captures a
 * durable closing episode from its metadata and removes it; no checkpoint means a
 * clean close or a short session. It cannot make LLM-quality suggestions. On every
 * exit path it also retries queued team writes (outbox) within a bounded budget.
 * Input: JSON on stdin (Claude Code SessionEnd hook format: session_id, cwd,
 *        reason). Never blocks; SessionEnd output is advisory.
 */

export async function run(_args: string[], flags: GlobalFlags): Promise<void> {
  const input = readHookPayload()
  const root = plurRoot(flags.path)
  // Whatever the folder's mode: this session's hook files (one is a copy of
  // the user's latest prompt), its question codes and the guard's sentinel.
  endSession(root, input.session_id)
  try { unlinkSync(join(tmpdir(), `plur-session-${hookSessionKey(input.session_id)}`)) } catch { /* never marked */ }

  // Nothing more unless the folder map says on; an off folder gets no flush either.
  const dir = payloadDir(input)
  const policy = hookFolderPolicy(dir, flags)
  if (!isWorkingMode(policy)) return
  // The close first: it is the cheaper, more important half. Whatever happens
  // to it, the queued team writes are still sent, bound to the payload's
  // folder, not this process's.
  try {
    closeSession(input, policy, root, flags)
  } catch (err) {
    process.stderr.write(`[plur] hook-session-end: checkpoint not closed: ${(err as Error)?.message ?? String(err)}\n`)
  }
  await flushOutboxForHook(flags, { hook: 'hook-session-end', budgetMs: HOOK_OUTBOX_BUDGET_MS.claudeSessionEnd, folder: { dir, policy } })
}

/**
 * Closes the session's checkpoint, when it left one: plur_session_end did not
 * run (it removes the checkpoint), so the session is captured here.
 */
function closeSession(input: Record<string, unknown>, policy: FolderPolicy, root: string, flags: GlobalFlags): void {
  const text = (v: unknown) => typeof v === 'string' && v ? v : undefined
  const payload = { session_id: text(input.session_id), cwd: text(input.cwd), reason: text(input.reason) }
  // remote-only: no timeline capture. The session's
  // checkpoint (its metadata) is dropped too, so no later session captures it.
  const remoteOnly = policy.mode === 'remote-only'

  const checkpointPath = findCheckpoint(root, hookSessionKeys(input.session_id))
  if (!checkpointPath) return
  let checkpoint: any
  try {
    checkpoint = JSON.parse(readFileSync(checkpointPath, 'utf8'))
  } catch {
    // Unparseable: kept, not deleted. It is written atomically, so this is
    // corruption on disk, and it is the session's only durable record. The
    // next session start's deferred wrap-up can still find it.
    return
  }
  if (!checkpoint) return
  // The checkpoint's OWN folder decides too: a
  // payload without a usable cwd falls back to this process's folder, which
  // may not be the session's. When in doubt, nothing is captured.
  let checkpointPolicy: { mode: string; reason?: string } | null = null
  if (typeof checkpoint.cwd === 'string' && checkpoint.cwd) {
    checkpointPolicy = hookFolderPolicy(checkpoint.cwd, flags)
  }
  if (remoteOnly || checkpointPolicy?.mode === 'remote-only') {
    try { unlinkSync(checkpointPath) } catch { /* gone */ }
    return
  }
  // An unresolvable folder, or one that is off or undecided by now: no
  // capture; the checkpoint stays for a later session to decide. A folder
  // that is gone has nothing left to decide about, unless it is off.
  if (checkpointPolicy && checkpointPolicy.mode !== 'on' &&
    (checkpointPolicy.mode === 'off' || checkpointPolicy.reason || existsSync(checkpoint.cwd))) return

  // Build a conservative, metadata-only summary — the same information the
  // deferred wrap-up reports, but captured as a durable episode.
  const started = checkpoint.started_at ? new Date(checkpoint.started_at) : null
  const ended = checkpoint.last_checkpoint ? new Date(checkpoint.last_checkpoint) : null
  let durationStr = ''
  if (started && ended && !isNaN(started.getTime()) && !isNaN(ended.getTime())) {
    const durationMin = Math.max(0, Math.round((ended.getTime() - started.getTime()) / 60000))
    durationStr = durationMin >= 60
      ? `${Math.floor(durationMin / 60)}h ${durationMin % 60}m`
      : `${durationMin}m`
  }
  const cwd = payload.cwd || checkpoint.cwd || ''
  const project = cwd ? cwd.split('/').slice(-2).join('/') : ''
  const reason = payload.reason ? ` (reason: ${payload.reason})` : ''

  const summary =
    `Session auto-closed on SessionEnd${reason} without an explicit plur_session_end. ` +
    `${checkpoint.stop_count ?? 0} responses` +
    `${durationStr ? `, ${durationStr}` : ''}` +
    `${project ? `, ${project}` : ''}.`

  let captured = false
  try {
    const plur = createPlur(flags)
    plur.capture(summary, {
      channel: 'hook',
      agent: 'claude-code',
      session_id: checkpoint.session_id || payload.session_id,
      tags: ['session-end', 'auto-close'],
    })
    captured = true
  } catch (err) {
    // Capture is best-effort — never let a SessionEnd hook fail the session.
    // But do NOT delete the checkpoint below when it fails: the checkpoint is
    // the session's only durable record, and on a full disk (or any capture
    // failure) unlinking it would be silent data loss. Retaining it lets the
    // next session_start's deferred wrap-up recover the session. Advisory stderr only — SessionEnd output is not
    // surfaced to the user.
    process.stderr.write(
      `[plur] hook-session-end: capture failed, retaining checkpoint for recovery: ` +
      `${(err as Error)?.message ?? String(err)}\n`,
    )
  }

  // Clean up the checkpoint ONLY after a successful capture, so the session's
  // durable record survives a failed capture. On success this also prevents
  // the next session_start's deferred wrap-up from double-reporting this
  // session.
  if (captured) {
    try { unlinkSync(checkpointPath) } catch {}
  }
}
