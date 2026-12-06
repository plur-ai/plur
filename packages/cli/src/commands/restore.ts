/**
 * `plur restore` — list, inspect and restore validity-gated store snapshots.
 *
 * Restoring is itself a whole-corpus overwrite, which is the exact operation
 * the store's write guards exist to constrain. So the default is to SHOW the plan, not
 * to perform it: `plur restore` prints what would happen, and only
 * `--yes` actually writes.
 */
import type { GlobalFlags } from '../plur.js'
import { readFileSync } from 'fs'
import yaml from 'js-yaml'
import { detectPlurStorage, listBackups, loadConfig, pinDecision, planRestore, restoreBackup, restoreFolderRefusal, checkOwnerTerminal, confirmOwner, resolveFolderPolicy, RemoteOnlyWriteError, type PinActor, type RestorePlan } from '@plur-ai/core'
import { shouldOutputJson, outputJson, outputText, exit } from '../output.js'
import { requirePinPolicyConfirmation } from '../lib/pin-confirm.js'

/** Ids of the rows in force as pins (present, active, pinned) in a store file; empty for a file that does not read. */
function livePinIds(file: string): Set<string> {
  try {
    const doc = yaml.load(readFileSync(file, 'utf8')) as { engrams?: unknown } | null
    const rows = Array.isArray(doc?.engrams) ? doc.engrams as Array<{ id?: unknown; pinned?: unknown; status?: unknown }> : []
    return new Set(rows.filter(r => r && r.pinned === true && r.status === 'active' && typeof r.id === 'string').map(r => r.id as string))
  } catch {
    return new Set()
  }
}

/**
 * H12 for a snapshot: how many engrams restoring `snapshot` over `current`
 * would pin again (in force as pins in the snapshot, not in the current
 * store). An unreadable current store counts every snapshot pin.
 */
export function restorePutsPinsBack(snapshot: string, current: string): number {
  const now = livePinIds(current)
  return [...livePinIds(snapshot)].filter(id => !now.has(id)).length
}

/** Memories forgotten since the snapshot, as lines to read before deciding. Only the owner's terminal shows their text. */
function forgottenLines(plan: RestorePlan): string[] {
  const n = plan.forgotten.length
  if (n === 0) return []
  const text = checkOwnerTerminal({ what: 'plur restore' }).ok
  return [
    `${n} memor${n === 1 ? 'y' : 'ies'} in this snapshot ${n === 1 ? 'was' : 'were'} forgotten since:`,
    ...plan.forgotten.slice(0, 20).map(f => `  ${f.id}${text ? `  ${f.statement.replace(/\s+/g, ' ').slice(0, 70)}` : ''}`),
    ...(n > 20 ? [`  … and ${n - 20} more`] : []),
  ]
}

/** A forgotten memory's text is not printed for a program to read. */
const withoutForgotten = <T extends RestorePlan>(plan: T) => ({ ...plan, forgotten: plan.forgotten.map(({ statement: _text, ...f }) => f) })

const verifies = (plan: RestorePlan) => plan.integrityOk && plan.validity.ok

function usage(): never {
  exit(1, [
    'Usage:',
    '  plur restore --list                 Show available snapshots',
    '  plur restore [--date <YYYY-MM-DD>]  Show what restoring would do (default: newest)',
    '  plur restore --yes [--date <D>]     Actually restore',
    '',
    'Options:',
    '  --keep-forgotten        Memories forgotten since the snapshot stay forgotten (no question)',
    '  --bring-back-forgotten  Bring them back (asks you at a terminal)',
    '  --queue                 Also put back the queued team saves of that day that were never sent',
    '  --force                 Restore a snapshot that fails verification (asks you at a terminal; inspect it first)',
  ].join('\n'))
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  // Paths are resolved directly rather than through a Plur instance: this
  // command exists for the case where the store is unreadable, and constructing
  // an engine would be the very thing that fails.
  const paths = detectPlurStorage(flags.path)
  const root = paths.root
  const storePath = paths.engrams

  let list = false
  let confirm = false
  let force = false
  let keepForgotten = false
  let bringBack = false
  let queue = false
  let date: string | undefined

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--list') list = true
    else if (arg === '--yes') confirm = true
    else if (arg === '--force') force = true
    else if (arg === '--keep-forgotten') keepForgotten = true
    else if (arg === '--bring-back-forgotten') bringBack = true
    else if (arg === '--queue') queue = true
    else if (arg === '--date' && i + 1 < args.length) date = args[++i]
    else if (arg === '--help' || arg === '-h') usage()
    else usage()
  }

  if (keepForgotten && bringBack) return exit(1, '--keep-forgotten and --bring-back-forgotten exclude each other.')

  // Where memory is off, not even the list is read.
  if (restoreFolderRefusal(root) === 'off') {
    return exit(1, `Memory is off in this folder (${process.cwd()}), so plur restore does nothing here. Run it from another folder.`)
  }

  // A remote-only folder never uses the personal store: restoring it from
  // there is refused, as compact and sync are. A folder map that cannot be
  // read does not block this command.
  if (confirm) {
    let policy: ReturnType<typeof resolveFolderPolicy> | null = null
    try { policy = resolveFolderPolicy(process.cwd(), { root, readOnly: true }) } catch { policy = null }
    if (policy?.mode === 'remote-only') {
      return exit(1, new RemoteOnlyWriteError(process.cwd(), policy.scope ?? null, undefined, 'local-store',
        'Restoring the store from a snapshot (run it outside the remote-only folder)').message)
    }
  }

  if (list) {
    const backups = listBackups(root)
    if (shouldOutputJson(flags)) return outputJson({ backups })
    if (backups.length === 0) {
      return outputText(`No snapshots yet in ${root}/backups.\nOne is taken on the first store write each day.`)
    }
    outputText(
      backups
        .map(b => `${b.stamp}  ${String(b.count ?? '?').padStart(6)} engrams  ${(b.size / 1024).toFixed(1)} KiB${b.sha256 ? '' : '  (no sidecar — unverifiable)'}`)
        .join('\n'),
    )
    return
  }

  let plan
  try {
    plan = planRestore(root, storePath, date)
  } catch (err) {
    return exit(1, (err as Error).message)
  }

  if (!confirm) {
    if (shouldOutputJson(flags)) return outputJson({ dry_run: true, ...withoutForgotten(plan) })
    const lines = [
      `Would restore: ${plan.backup.path}`,
      `  taken:     ${plan.backup.stamp}`,
      `  engrams:   ${plan.validity.count ?? '?'}`,
      `  integrity: ${plan.integrityOk ? 'sha256 matches sidecar' : 'FAILED — ' + (plan.backup.sha256 ? 'bytes do not match sidecar' : 'no sidecar')}`,
      `  validity:  ${plan.validity.ok ? 'passes all checks' : 'FAILED — ' + plan.validity.reasons.join('; ')}`,
    ]
    if (plan.wouldLose.length > 0) {
      lines.push(
        '',
        `${plan.wouldLose.length} engram(s) in the CURRENT store are not in this snapshot and would be replaced:`,
        ...plan.wouldLose.slice(0, 20).map(id => `  ${id}`),
        ...(plan.wouldLose.length > 20 ? [`  … and ${plan.wouldLose.length - 20} more`] : []),
      )
    }
    if (plan.unrecoverable.length > 0) {
      lines.push(
        '',
        `History records ${plan.unrecoverable.length} engram(s) created after this snapshot that it does not contain:`,
        ...plan.unrecoverable.slice(0, 20).map(id => `  ${id}`),
      )
    }
    if (plan.forgotten.length > 0) lines.push('', ...forgottenLines(plan), 'They stay forgotten unless you bring them back.')
    if (plan.queued.length > 0) lines.push('', `${plan.queued.length} team save(s) were queued that day and nothing shows them as sent or cancelled. --queue puts them back in the queue.`)
    lines.push('', 'Nothing has been changed. Re-run with --yes to restore.')
    return outputText(lines.join('\n'))
  }

  // Only the owner overrides a failed check, or brings a forgotten memory back.
  if (force && !verifies(plan)) {
    const answer = await confirmOwner({
      what: `Restoring ${plan.backup.path} although it fails verification`,
      question: `${plan.backup.path} fails verification: ${[...(plan.integrityOk ? [] : ['its bytes do not match the recorded hash']), ...plan.validity.reasons].join('; ')}.\nRestore it anyway? Type "yes": `,
    })
    if (!answer.confirmed) return exit(1, answer.reason === 'refused' ? answer.refusal.message : 'Not restored. Nothing was changed.')
  }
  if (plan.forgotten.length > 0 && !keepForgotten) {
    const listed = forgottenLines(plan).join('\n')
    const what = 'Bringing back forgotten memories'
    const terminal = checkOwnerTerminal({ what })
    if (!terminal.ok) {
      return exit(1, `${listed}\n${bringBack ? `${terminal.message}\n` : ''}Nothing was changed. To restore and leave them forgotten, add --keep-forgotten.`)
    }
    const answer = await confirmOwner({ what, question: `${listed}\nBring them back too? Type "yes"; anything else restores the rest and leaves them forgotten: ` })
    bringBack = answer.confirmed
  }
  if (plan.queued.length > 0 && !queue && checkOwnerTerminal({ what: 'plur restore' }).ok) {
    const answer = await confirmOwner({
      what: 'plur restore', question: `${plan.queued.length} team save(s) were queued that day and nothing shows them as sent or cancelled.\nPut them back in the queue? Type "yes": `,
    })
    queue = answer.confirmed
  }

  // A restore that pins engrams again asks what an undo that puts pins back
  // asks (H12): under pinning.agents request/deny, a confirmation typed at
  // an interactive terminal. The policy is read from config.yaml as it is.
  const repinned = restorePutsPinsBack(plan.backup.path, storePath)
  if (repinned > 0) {
    const policy = { pinPolicyFor: (actor?: PinActor) => pinDecision(loadConfig(paths.config), actor) }
    await requirePinPolicyConfirmation(policy, `Restore ${plan.backup.stamp}, which pins ${repinned} engram${repinned === 1 ? '' : 's'} again`)
  }

  try {
    const result = restoreBackup(root, storePath, {
      // The snapshot that was shown and confirmed, also when a newer one is taken meanwhile.
      stamp: plan.backup.stamp, force, queue, bringBack: bringBack ? plan.forgotten.map(f => f.id) : [],
    })
    if (shouldOutputJson(flags)) return outputJson(withoutForgotten(result))
    outputText(
      [
        `Restored ${result.backup.path} (${result.validity.count} engrams).`,
        `Previous store kept at ${result.supersededPath}.`,
        ...(result.wouldLose.length > 0
          ? [`${result.wouldLose.length} engram(s) from the previous store are not in this snapshot — see that file.`]
          : []),
        ...(result.forgotten.length > 0 ? [`${result.forgotten.length} memor${result.forgotten.length === 1 ? 'y' : 'ies'} forgotten since the snapshot: ${bringBack ? 'brought back' : 'still forgotten'}.`] : []),
        ...(result.requeued > 0 ? [`${result.requeued} team save(s) put back in the queue. \`plur outbox\` lists them.`] : []),
      ].join('\n'),
    )
  } catch (err) {
    exit(1, (err as Error).message)
  }
}
