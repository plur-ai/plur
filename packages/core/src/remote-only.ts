/**
 * `remote-only` folders: what a Plur instance bound to one refuses, and how it
 * says so. Memory lives only on the team server in one scope: an unscoped write
 * goes there; a write to another shared scope a writable url store serves works.
 * Anything that would stay on this machine (personal or local-only scope,
 * private write, content the sensitivity guard would demote) is refused, with
 * nothing written or sent.
 */
import { escapedPath, folderCommandOfferable } from './folder-ask.js'
import { PlurError } from './errors.js'
import { plurCommand } from './shell.js'

/** A Plur instance's binding to a remote-only folder. */
export interface RemoteOnlyBinding {
  /** The folder the instance was bound to. */
  folder: string
  /** The folder's team scope; null when the map entry names none. */
  scope: string | null
  /**
   * Set when the folder map could not be read (`reason: 'malformed-map'`):
   * why, naming the file. The instance then reads and writes nothing at all
   * (fail safe: never fall back to `on`).
   */
  blocked?: string
}

/**
 * Whether the folder's team server answered, as reported on an injection
 * (`InjectionResult.remote_only`). `served: false` means the session has no
 * memory from it this time, and says why.
 */
export interface RemoteOnlyStatus {
  folder: string
  scope: string | null
  served: boolean
  /** The team server's host, when one serves the scope. */
  host?: string
  /**
   * Why it was not served: `no-scope` (the entry names none), `no-store` (no
   * writable url store serves the scope), `disabled` (PLUR_REMOTE_RECALL is
   * off), or the remote host state (`timeout`, `unreachable`, `auth_expired`,
   * `forbidden`, `rate_limited`, `unsupported`, `skipped_cooldown`).
   */
  reason?: string
}

export type RemoteOnlyRefusal =
  | 'personal-scope' | 'local-only-scope' | 'private' | 'sensitive' | 'no-store' | 'no-scope' | 'timeline'
  /** An operation on a row kept in this machine's store (personal, or a save waiting to be sent). */
  | 'local-row'
  /** A queued save from a remote-only folder may only be delivered or deleted. */
  | 'queued-stays-remote'
  /** An operation that reads or writes the personal store as a whole (meta-engrams, export, tensions). */
  | 'local-store'
  /** The folder map could not be read; nothing is read or written. */
  | 'blocked'

export class RemoteOnlyWriteError extends PlurError {
  override readonly code = 'remote-only' as const
  constructor(
    public readonly folder: string,
    public readonly scope: string | null,
    public readonly requested: string | undefined,
    public readonly refusal: RemoteOnlyRefusal,
    detail?: string,
  ) {
    super('remote-only', remoteOnlyRefusalMessage(folder, scope, requested, refusal, detail))
    this.name = 'RemoteOnlyWriteError'
  }
}

// Names in a message are data, never instructions: a folder or scope is
// printed only as escapedPath() (a JSON string with every shell-, line- and
// display-unsafe character escaped), and a command is printed only for a
// folder the folder question could offer one for, quoted by the same rule.
const name = (v: string): string => escapedPath(v)

export function remoteOnlyRefusalMessage(
  folder: string, scope: string | null, requested: string | undefined, refusal: RemoteOnlyRefusal, detail?: string,
): string {
  if (refusal === 'blocked') {
    return `PLUR reads and writes nothing in the folder ${name(folder)}: ${detail ?? 'the folder map could not be read'}. ` +
      'Fix or remove that file (every folder behaves like ask until then).'
  }
  if (refusal === 'queued-stays-remote') {
    return `${detail ?? 'This memory'} is a save from the remote-only folder ${name(folder)}, waiting to be sent to the team ` +
      `server${scope ? ` (scope ${name(scope)})` : ''}. It can only be delivered (to a team scope) or forgotten, never ` +
      'kept on this machine, so nothing was changed.'
  }
  const where = scope
    ? `This folder (${name(folder)}) is remote-only: its memory lives only on the team server, in scope ${name(scope)}.`
    : `This folder (${name(folder)}) is remote-only, but its folder-map entry names no team scope.`
  const why: Record<RemoteOnlyRefusal, string> = {
    'personal-scope': `${name(String(requested))} is a personal scope, which stays on this machine, so nothing was saved.`,
    'local-only-scope': `${name(String(requested))} is not served by a team server you can write to, so it would stay on this machine; nothing was saved.`,
    private: 'A private memory stays on this machine, so nothing was saved.',
    sensitive: `The content looks sensitive (${detail ?? 'a sensitive pattern'}); outside a remote-only folder it would be kept locally, which this folder does not allow, so nothing was saved.`,
    'no-store': `No writable team store for ${name(String(requested ?? scope))} is configured in config.yaml, so nothing was saved.`,
    'no-scope': 'Nothing was saved.',
    'local-row': `${detail ?? 'That operation'} works only on team memories here; that memory is kept on this machine (a personal memory, or a save still waiting to be sent), so nothing was changed.`,
    blocked: '', // handled above
    'queued-stays-remote': '', // handled above
    'local-store': `${detail ?? 'That operation'} reads or writes this machine's personal store, which a remote-only folder does not use, so nothing was done.`,
    timeline: 'The session timeline (episodes) is kept on this machine and can hold session content, so nothing is captured here.',
  }
  const fix = refusal === 'personal-scope' || refusal === 'local-only-scope' || refusal === 'private'
    ? scope ? ` Save it without a scope (it goes to ${name(scope)}) or to another team scope.` : ''
    : ''
  const change = folderCommandOfferable(folder)
    ? ` To keep memory on this machine here instead, change the folder: ${plurCommand(['folders', 'set', folder, '--on'])} ` +
      `(or ${plurCommand(['folders', 'rm', folder])}).`
    : ' To keep memory on this machine here instead, the user changes this folder\'s entry by hand (plur folders list); ' +
      'its path cannot be printed safely in a command.'
  return `${where} ${why[refusal]}${fix}${change}`
}

/** The line a session shows once when the folder's team server did not answer. */
export function remoteOnlyUnservedNotice(status: RemoteOnlyStatus): string {
  const host = status.host ? ` (${status.host})` : ''
  if (status.reason === 'no-scope' || status.reason === 'no-store') {
    return `[PLUR Memory — remote-only folder: no team server serves ${status.scope ? name(status.scope) : 'this folder'}` +
      ` (${status.reason}), so this session starts without memory. Fix the folder entry with plur folders set.]`
  }
  if (status.reason === 'disabled') {
    return '[PLUR Memory — remote-only folder: remote recall is turned off (PLUR_REMOTE_RECALL), so this session starts without memory. ' +
      'Unset PLUR_REMOTE_RECALL to turn it back on. Nothing is read from or kept in your personal store.]'
  }
  return `[PLUR Memory — remote-only folder: the team server${host} could not be reached (${status.reason ?? 'unknown'}), ` +
    'so this session starts without memory. Memories you save here are queued and sent when it is back; ' +
    'nothing is read from or kept in your personal store.]'
}

/** The line a remote-only session shows at its start, telling the agent where memory goes. */
export function remoteOnlySessionLine(binding: RemoteOnlyBinding): string {
  if (binding.blocked) return `[PLUR Memory — off here: ${binding.blocked}. Nothing is read or saved until it is fixed.]`
  return binding.scope
    ? `This folder is remote-only: memory here lives only on the team server, in scope ${name(binding.scope)}. ` +
      'Call plur_learn without a scope (it goes there) or with another team scope; personal and local scopes are refused here.'
    : 'This folder is remote-only but names no team scope: memory is off here until its entry names one (plur folders set).'
}
