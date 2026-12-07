/**
 * Outbox entry classification, so session start, status, doctor and `plur outbox` report a refused write in one line:
 *   - `retrying`     — the next flush may succeed (no answer, 408/425/429, 5xx).
 *   - `needs_action` — a person must act (any other 4xx, no writable store, or a write the server keeps failing on).
 * Which failure means which is `FAILURE_POLICY` in remote-failure.ts; this file words it.
 * Pure: reads the recorded failure only. Ambiguous evidence → `retrying` (a false `needs_action` turns doctor red
 * and backs off an entry that may succeed).
 */
import { FAILURE_POLICY, failureKindOfStatus, PER_WRITE_FAILURE_LIMIT, type FailureRecord, type RemoteFailureKind } from './remote-failure.js'

export type OutboxState = 'retrying' | 'needs_action'

/** HTTP statuses a retry cannot change. @deprecated Since 0.25.0, nothing in PLUR uses it; removed in 0.26. */
export const NEEDS_ACTION_STATUSES: ReadonlySet<number> = new Set(
  Array.from({ length: 100 }, (_, i) => 400 + i).filter(s => FAILURE_POLICY[failureKindOfStatus(s)].state === 'needs_action'),
)

/**
 * How long an automatic flush waits before re-dialling a `needs_action`
 * entry: at most one attempt per day. An explicit flush (`plur outbox
 * --flush`, `plur_outbox { flush: true }`) ignores it, so a user who has just
 * fixed the cause does not wait. Entries are never dropped for backing off.
 */
export const NEEDS_ACTION_RETRY_MS = 24 * 60 * 60 * 1000

/** Unknown credentials cannot prove that a refusal has been remedied. */
export function credentialChanged(previous: string | undefined, current: string | undefined): boolean {
  return !!previous && !!current && previous !== current
}

/**
 * Text a server sends when it refuses a write to a scope outright. Matched only
 * when no status was recorded (older entries may lack one).
 */
const REFUSAL_TEXT = /cannot write to scope|not (?:allowed|permitted|authori[sz]ed) to write/i

/**
 * Pull an HTTP status out of an error message this client wrote: `Remote
 * store append failed: 403 ...` or `HTTP 403 from ...`. Deliberately narrow:
 * a number elsewhere in a message is not a status.
 */
export function statusFromErrorText(text: string | undefined): number | undefined {
  if (!text) return undefined
  const m = /\bfailed: (\d{3})\b/.exec(text) ?? /\bHTTP (\d{3})\b/.exec(text)
  if (!m) return undefined
  const n = Number(m[1])
  return n >= 100 && n <= 599 ? n : undefined
}

/**
 * The kind of failure a queue entry records: its status, else the kind stored
 * for a failure without one. An entry from an older version may have neither;
 * then the status this client wrote into its message, or a refusal's text.
 */
export function recordedFailureKind(entry: FailureRecord & { last_error?: string }): RemoteFailureKind | undefined {
  const status = typeof entry.last_status === 'number' ? entry.last_status
    : entry.last_failure === undefined ? statusFromErrorText(entry.last_error) : undefined
  if (status !== undefined) return failureKindOfStatus(status)
  if (typeof entry.last_failure === 'string' && entry.last_failure in FAILURE_POLICY) return entry.last_failure
  return REFUSAL_TEXT.test(entry.last_error ?? '') ? 'forbidden' : undefined
}

/**
 * Where the user acts on a queued write: a terminal (the default), or the
 * Claude Desktop extension, whose user has its settings and a restart, not
 * terminal commands (#1977).
 */
export type RemedyHost = 'terminal' | 'claude-desktop'

export interface OutboxFailureInput {
  /** Where the next step is carried out; words it for that place. Default `terminal`. */
  host?: RemedyHost
  /** HTTP status of the last failed push, when one was recorded. */
  last_status?: number
  /** Kind of the last failed push, when it got no status. */
  last_failure?: RemoteFailureKind
  /** Failures in a row that point at this write's own content. */
  write_failures?: number
  /** Message of the last failed push. */
  last_error?: string
  /** False when config has no writable url store for the entry's scope. */
  has_store?: boolean
  /** Entry scope, used to word the next step. */
  scope?: string
}

export interface OutboxVerdict {
  state: OutboxState
  /** One line: why retrying will not help (`needs_action`), or why a
   *  `retrying` entry is held on this machine (its push claim). */
  reason?: string
  /** One line: a real command or change that would help. */
  next_step?: string
}

/**
 * Prefix of `last_error` when a flush could not record the entry's push claim.
 * Not a push failure: the entry stays `retrying`, with a reason and next step
 * so the listing, doctor and status can say why.
 */
export const OUTBOX_CLAIM_ERROR_PREFIX = 'push claim could not be recorded: '

/** The message of a token whose `token_env` variable is unset; names the variable. */
const TOKEN_ENV_UNSET = /environment variable (\S+), which is unset or empty/

export function classifyOutboxFailure(input: OutboxFailureInput): OutboxVerdict {
  const v = classifyForTerminal(input)
  return input.host === 'claude-desktop' ? forClaudeDesktop(input, v) : v
}

/**
 * The same verdict with the next step a Claude Desktop user can take: the
 * extension's settings and a restart (a restart is a session start, which
 * sends the queue), or a PLUR tool. No terminal command.
 */
function forClaudeDesktop(input: OutboxFailureInput, v: OutboxVerdict): OutboxVerdict {
  if (v.state !== 'needs_action') return v
  const scope = input.scope ?? '<scope>'
  const kind = recordedFailureKind(input)
  const settings = "the PLUR extension's settings in Claude Desktop"
  const sends = 'then restart Claude Desktop; the next session start sends it'
  let next: string | undefined
  if (input.has_store === false || kind === 'not_found') next = `check the server address in ${settings}, ${sends}`
  // The extension keeps the key itself, so a key in the settings replaces the variable.
  else if (TOKEN_ENV_UNSET.test(input.last_error ?? '')) next = `put a working key in ${settings}, ${sends}`
  else if (kind === 'auth') next = `put a working key in ${settings}, ${sends}`
  else if (kind === 'local') next = `check the key and the server address in ${settings}, ${sends}`
  else if (kind === 'forbidden') next = `ask the server's admin for write access to ${scope}, ${sends}`
  else if (kind !== undefined) next = 'read the error with the plur_outbox tool, and retire the write with plur_forget'
  else next = v.next_step?.replace(/,? then `plur outbox --flush`/g, `, ${sends}`)
  return { ...v, ...(next ? { next_step: next } : {}) }
}

function classifyForTerminal(input: OutboxFailureInput): OutboxVerdict {
  const scope = input.scope ?? '<scope>'
  // The id is not embedded: the same line is shown once per scope and reason, over
  // several entries, next to the listing that names them.
  const rescope = '`plur rescope <id> --to <other scope>`'
  const retry = 'then `plur outbox --flush`'

  if (input.last_error?.startsWith(OUTBOX_CLAIM_ERROR_PREFIX)) {
    return {
      state: 'retrying',
      reason: `its push claim could not be recorded on this machine (${input.last_error.slice(OUTBOX_CLAIM_ERROR_PREFIX.length)})`,
      next_step: 'check that the PLUR store\'s cache/outbox-claims folder can be written (disk space, permissions); a later flush sends it',
    }
  }

  if (input.has_store === false) {
    return {
      state: 'needs_action',
      reason: `no writable store is registered for ${scope}`,
      next_step: `register a writable store for ${scope} in config.yaml (\`plur stores list\` shows what is registered), ${retry}; or move it with ${rescope}`,
    }
  }

  // The token's `token_env` variable is unset: nothing was sent, and only
  // setting the variable fixes it.
  const unsetVar = TOKEN_ENV_UNSET.exec(input.last_error ?? '')?.[1]
  if (unsetVar) {
    return {
      state: 'needs_action',
      reason: `the token for ${scope} comes from the environment variable ${unsetVar}, which is unset or empty where PLUR runs`,
      next_step: `set ${unsetVar} where PLUR runs, ${retry}`,
    }
  }

  const kind = recordedFailureKind(input)
  if (kind === undefined) return { state: 'retrying' }
  // Our own wording (authenticated-fetch.ts), recorded with the attempt: it names the store and the fix.
  const address = kind === 'local' ? /^the team store \S+ (?:uses plain http|redirects to )/.exec(input.last_error ?? '') : null
  if (address) {
    return { state: 'needs_action', reason: input.last_error!, next_step: `correct the url of the ${scope} store in config.yaml, ${retry}` }
  }
  const status = typeof input.last_status === 'number' ? input.last_status
    : input.last_failure === undefined ? statusFromErrorText(input.last_error) : undefined
  const said = status === undefined ? '' : ` (${status})`
  const rejected = `read the error with \`plur outbox\`; move it with ${rescope}, or retire it with \`plur forget <id>\``
  if ((input.write_failures ?? 0) >= PER_WRITE_FAILURE_LIMIT) {
    return { state: 'needs_action', reason: `the store fails on this write's content${FAILURE_POLICY[kind].perWrite ? said : ''}, ${PER_WRITE_FAILURE_LIMIT} or more times`, next_step: rejected }
  }
  if (FAILURE_POLICY[kind].state === 'retrying') return { state: 'retrying' }
  const action = (reason: string, next_step: string): OutboxVerdict => ({ state: 'needs_action', reason, next_step })
  switch (kind) {
    case 'auth':
      return action(`the store rejected the credentials${said}`, `refresh the token for the ${scope} store in config.yaml, ${retry}`)
    case 'forbidden':
      return action(`the store refused writes to ${scope}${said}`, `get write access to ${scope} from the store's admin, ${retry}; or move it with ${rescope}`)
    case 'not_found':
      return action(`the store does not know ${scope}${said}`, `check the url and scope registered for ${scope} (\`plur stores list\`), ${retry}; or move it with ${rescope}`)
    case 'local':
      return action(`the request for ${scope} could not be built on this machine`, `check the url and token of the ${scope} store in config.yaml, ${retry}`)
    case 'key_conflict':
      return action(`the store already has another version of this write${said}`, `check on the server what it holds; then retire this copy with \`plur forget <id>\`, or move it with ${rescope}`)
    default:
      return action(`the store rejected the engram as invalid${said}`, rejected)
  }
}

/**
 * A failed git step, with what became of the queue in the same sync: the two
 * are independent, and the caller asked for both.
 */
export async function flushAfterFailedSync(
  gitError: unknown,
  plur: { flushOutbox(): Promise<{ flushed: number }>; outboxCount(): Promise<number> },
): Promise<Error> {
  const message = gitError instanceof Error ? gitError.message : String(gitError)
  let queue: string
  try {
    const { flushed } = await plur.flushOutbox()
    const left = await plur.outboxCount()
    queue = flushed === 0 && left === 0 ? '' : `\nThe git step failed; ${flushed} queued team write(s) were delivered, ${left} still queued.`
  } catch (err) {
    queue = `\nThe queued team writes were not sent either: ${(err as Error).message}`
  }
  return new Error(message + queue, { cause: gitError })
}

export interface OutboxEntryLike {
  id: string
  target_scope: string
  state: OutboxState
  reason?: string
  next_step?: string
}

export interface OutboxSummary {
  pending: number
  retrying: number
  needs_action: number
  /** One row per (scope, reason) with needs_action entries, each with that reason's next step. */
  scopes: Array<{ scope: string; count: number; reason: string; next_step: string }>
  /** `retrying` entries held on this machine for a stated reason (a push
   *  claim that could not be recorded), one row per reason. */
  held?: Array<{ count: number; reason: string; next_step: string }>
}

export function summarizeOutbox(entries: readonly OutboxEntryLike[]): OutboxSummary {
  // Keyed by scope AND reason: one scope can hold entries refused for
  // different reasons, and each reason has its own next step.
  const rows = new Map<string, { scope: string; count: number; reason: string; next_step: string }>()
  let needs = 0
  const held = new Map<string, { count: number; reason: string; next_step: string }>()
  for (const e of entries) {
    if (e.state !== 'needs_action') {
      if (e.reason) {
        const h = held.get(e.reason)
        if (h) h.count++
        else held.set(e.reason, { count: 1, reason: e.reason, next_step: e.next_step ?? 'run `plur outbox`' })
      }
      continue
    }
    needs++
    const reason = e.reason ?? 'retrying cannot fix it'
    const key = `${e.target_scope}\u0000${reason}`
    const row = rows.get(key)
    if (row) row.count++
    else rows.set(key, {
      scope: e.target_scope, count: 1, reason, next_step: e.next_step ?? 'run `plur outbox`',
    })
  }
  return {
    pending: entries.length, retrying: entries.length - needs, needs_action: needs, scopes: [...rows.values()],
    ...(held.size > 0 ? { held: [...held.values()] } : {}),
  }
}

/** One human line per held reason, for outbox/doctor/status. */
export function describeHeld(summary: OutboxSummary): string[] {
  return (summary.held ?? []).map(h =>
    `${h.count} queued write(s) are held on this machine: ${h.reason}. Next: ${h.next_step}.`)
}

/** One human line per needs_action scope, for status/doctor/session_start. */
export function describeNeedsAction(summary: OutboxSummary): string[] {
  return summary.scopes.map(s =>
    `${s.count} queued write(s) for ${s.scope} will not deliver: ${s.reason}. Next: ${s.next_step}.`)
}

/**
 * A next step as prose, its commands left to the lines below it: an aside
 * that only names a command is dropped, and the outbox's own commands are
 * said in words. Any other command keeps its text, without backticks.
 * Shared by `plur doctor` and the session-start outbox lines.
 */
export function nextStepProse(next: string): string {
  return next
    .replace(/\s*\([^()]*`[^`]+`[^()]*\)/g, '')
    .replace(/`plur outbox --flush`/g, 'flush the outbox')
    .replace(/move it with `plur rescope[^`]*`/g, 'move the writes to another scope')
    .replace(/`/g, '')
    .replace(/[.\s]+$/, '')
}

/** The commands a next step names, in order (the text between backticks). */
export function nextStepCommands(next: string): string[] {
  return [...next.matchAll(/`([^`]+)`/g)].map(m => m[1])
}

export interface NeedsActionGroup {
  /** The reason with the scope taken out, so it reads for every scope in the group. */
  reason: string
  /** The next step with the scope taken out. */
  next: string
  rows: Array<{ scope: string; count: number }>
  count: number
}

/**
 * Undeliverable writes grouped by why, across scopes: each reason once, with
 * the scopes it holds and the step that resolves it. `plur doctor` and
 * session start both read this, so they say the same thing.
 */
export function groupNeedsActionByReason(
  scopes: ReadonlyArray<{ scope: string; count: number; reason?: string; next_step?: string }>,
): NeedsActionGroup[] {
  const general = (text: string | undefined, scope: string) =>
    (text ?? '').split(scope).join('<scope>').replace(/ for <scope>/g, '').trim()
  const groups = new Map<string, NeedsActionGroup>()
  for (const r of scopes) {
    const reason = general(r.reason, r.scope)
    const next = general(r.next_step, r.scope)
    const key = `${reason}\u0000${next}`
    const g = groups.get(key) ?? { reason, next, rows: [], count: 0 }
    g.rows.push({ scope: r.scope, count: r.count })
    g.count += r.count
    groups.set(key, g)
  }
  for (const g of groups.values()) g.rows.sort((a, b) => b.count - a.count)
  return [...groups.values()]
}

/** Scopes named per reason line before the rest are counted. */
const SESSION_SCOPES_PER_REASON = 3

/**
 * The outbox at session start, short: a header and one line per reason for
 * writes that will not deliver until someone acts (the same reason and step
 * `plur doctor` prints), and one line for writes that are only waiting to be
 * retried. No write is named; `plur outbox` lists them.
 *
 * @param retryHint - when the retryable writes are tried again, as the caller
 *   can do it (e.g. "the next session start or plur_sync").
 */
export function describeOutboxForSession(summary: OutboxSummary, opts: { retryHint: string; host?: RemedyHost }): string[] {
  const lines: string[] = []
  if (summary.needs_action > 0) {
    lines.push(
      `⚠️ OUTBOX: ${summary.needs_action} queued team write(s) will not deliver until someone acts; retrying does not help. `
      + `Tell the user. Nothing is dropped automatically; ${opts.host === 'claude-desktop' ? 'the plur_outbox tool lists them' : '`plur outbox` lists them'}.`,
    )
    for (const g of groupNeedsActionByReason(summary.scopes)) {
      const shown = g.rows.slice(0, SESSION_SCOPES_PER_REASON).map(r => `${r.scope} (${r.count})`)
      const rest = g.rows.length - shown.length
      const where = shown.join(', ') + (rest > 0 ? `, +${rest} more scope(s)` : '')
      const commands = nextStepCommands(g.next)
      const next = g.next ? ` Next: ${nextStepProse(g.next)}${commands.length ? ` (${commands.map(c => `\`${c}\``).join(', ')})` : ''}.` : ''
      lines.push(`- Will not deliver${g.reason ? ` (${g.reason})` : ''}: ${g.count} write(s) for ${where}.${next}`)
    }
  }
  const retrying = summary.retrying - (summary.held ?? []).reduce((n, h) => n + h.count, 0)
  if (retrying > 0) {
    lines.push(`${retrying} queued team write(s) could not be sent yet; they are retried on ${opts.retryHint}.`)
  }
  lines.push(...describeHeld(summary))
  return lines
}
