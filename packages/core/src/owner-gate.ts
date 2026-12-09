import { isatty } from 'tty'
import { existsSync } from 'fs'
import { join } from 'path'
import { createInterface } from 'readline'
import { FolderMapError, verifyFolderNonce, withFolderMapLock, type FolderAnswer } from './folders.js'
import { PlurError } from './errors.js'

/**
 * Owner-terminal friction gate for owner-only commands (pinning, folder decisions, trust grants, extensions).
 * Stops accidental agent execution via TTY + harness-env checks; not a security boundary against a shell-capable agent.
 */

/** Agent-harness environment variables checked alongside TTY state (best-effort friction). */
export const AGENT_ENV_MARKERS = ['CLAUDECODE', 'CODEX_SANDBOX', 'CODEX_THREAD_ID', 'CURSOR_AGENT', 'GEMINI_CLI', 'ANTIGRAVITY_AGENT', 'OPENCODE'] as const

/** The first agent marker set (non-empty, not "0") in `env`, or null. */
export function agentEnvironmentMarker(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const k of AGENT_ENV_MARKERS) {
    const v = env[k]
    if (v !== undefined && v !== '' && v !== '0') return k
  }
  return null
}

/** What the check reads from the process; every field can be given, for tests and embedders. */
export interface OwnerTerminalIO {
  stdinIsTTY?: boolean
  stdoutIsTTY?: boolean
  env?: NodeJS.ProcessEnv
}

export interface OwnerTerminalState {
  /** stdin is a terminal. */
  stdin: boolean
  /** stdout is a terminal. */
  stdout: boolean
  /** The agent-harness variable set in the environment, or null. */
  agentMarker: string | null
}

/** The one place PLUR reads whether a person's terminal is attached. */
export function ownerTerminalState(io: OwnerTerminalIO = {}): OwnerTerminalState {
  return {
    stdin: io.stdinIsTTY ?? isatty(0),
    stdout: io.stdoutIsTTY ?? isatty(1),
    agentMarker: agentEnvironmentMarker(io.env ?? process.env),
  }
}

export interface OwnerTerminalRequest {
  /** What is being asked, in the caller's words: "Pin ENG-1", "plur folders set". Opens the refusal. */
  what: string
  /** Why this needs the owner, when the caller has a reason to give: `pinning.agents is "request"`. */
  because?: string
  /** How the owner does it themselves. Default: "Run the command yourself in a terminal." */
  byHand?: string
  /** The `--nonce` the command was given, if any. A given nonce must be valid, at a terminal too. */
  nonce?: string
  /** The PLUR home whose folder question issued the nonce. Needed with `nonce`. */
  root?: string
  /** The folder the command is about. With `answer`, says the command has a nonce path. */
  folder?: string
  /** The answer the command records; a nonce works only for the answer it was issued for. */
  answer?: FolderAnswer
  /** The session the command names (`--session`, PLUR_FOLDER_SESSION). */
  session?: string
  /** As the write's own `literal` option: the folder is one real folder, not a pattern. */
  literal?: boolean
  home?: string
  now?: number
  io?: OwnerTerminalIO
}

export type OwnerRefusalReason = 'no-terminal' | 'agent-session' | 'nonce'

/** `code` is `owner-terminal-required`, `nonce-required`, or the nonce error code (`nonce-*`). */
export interface OwnerTerminalRefusal {
  ok: false
  reason: OwnerRefusalReason
  code: string
  message: string
  /** The agent-harness variable that was set (`reason: 'agent-session'`). */
  marker?: string
}

export type OwnerTerminalPass =
  | { ok: true; via: 'terminal' }
  /** Consumes the nonce; folder-map writes pass the nonce to the locked writer instead. */
  | { ok: true; via: 'nonce'; consume: () => void }

export class OwnerGateError extends PlurError {
  override readonly code: string
  readonly reason: OwnerRefusalReason
  readonly marker?: string
  constructor(refusal: OwnerTerminalRefusal) {
    super(refusal.code, refusal.message)
    this.name = 'OwnerGateError'
    this.code = refusal.code
    this.reason = refusal.reason
    if (refusal.marker !== undefined) this.marker = refusal.marker
  }
}

const UNKNOWN_NONCE = 'Unknown or already-used nonce; nothing was changed.'

function nonceCheck(req: OwnerTerminalRequest & { nonce: string }): OwnerTerminalPass | OwnerTerminalRefusal {
  const refused = (code: string, message: string): OwnerTerminalRefusal => ({ ok: false, reason: 'nonce', code, message })
  // Nonces authorize one folder and one answer; missing either authorizes nothing.
  if (req.root === undefined || req.folder === undefined || req.answer === undefined) return refused('nonce-unknown', UNKNOWN_NONCE)
  const { root, folder, answer, nonce } = req
  // Short-circuit before locking so a missing home is not created.
  if (!existsSync(join(root, 'folder-nonces'))) return refused('nonce-unknown', UNKNOWN_NONCE)
  try {
    // Lock because expired nonces are pruned on check.
    const consume = withFolderMapLock(root, () =>
      verifyFolderNonce(root, nonce, folder, answer, req.now, req.home, req.literal === true, req.session))
    return { ok: true, via: 'nonce', consume: () => withFolderMapLock(root, consume) }
  } catch (err) {
    if (err instanceof FolderMapError) return refused(err.code, err.message)
    throw err
  }
}

/**
 * Check whether the owner invoked this command: passes at an interactive terminal (both stdin and stdout TTYs,
 * no agent-harness env marker) or with a valid folder-question nonce for the exact folder/answer/session.
 * Otherwise the command is refused (friction only, not a security boundary).
 */
export function checkOwnerTerminal(req: OwnerTerminalRequest): OwnerTerminalPass | OwnerTerminalRefusal {
  if (req.nonce !== undefined) return nonceCheck({ ...req, nonce: req.nonce })
  const state = ownerTerminalState(req.io)
  if (state.stdin && state.stdout && state.agentMarker === null) return { ok: true, via: 'terminal' }
  const noncePath = req.folder !== undefined && req.answer !== undefined
  const needs = `${req.because ? `${req.because}, so it` : 'it'} needs the owner at an interactive terminal (stdin and stdout)` +
    (noncePath ? ', or the --nonce the folder question issued for exactly this folder and answer' : '')
  const byHand = req.byHand ?? 'Run the command yourself in a terminal.'
  const code = noncePath ? 'nonce-required' : 'owner-terminal-required'
  if (state.stdin && state.stdout) {
    return {
      ok: false, reason: 'agent-session', code, marker: state.agentMarker!,
      message: `${req.what} is refused: ${needs}, and this shell belongs to an agent session (${state.agentMarker} is set). ${byHand}`,
    }
  }
  const missing = !state.stdin && !state.stdout ? 'neither stdin nor stdout is a terminal'
    : !state.stdin ? 'stdin is not a terminal' : 'stdout is not a terminal'
  return { ok: false, reason: 'no-terminal', code, message: `${req.what} is refused: ${needs}, and ${missing}. ${byHand}` }
}

/** {@link checkOwnerTerminal}, throwing an {@link OwnerGateError} when it does not pass. */
export function requireOwnerTerminal(req: OwnerTerminalRequest): OwnerTerminalPass {
  const r = checkOwnerTerminal(req)
  if (!r.ok) throw new OwnerGateError(r)
  return r
}

export type OwnerConfirmation =
  | { confirmed: true }
  | { confirmed: false; reason: 'refused'; refusal: OwnerTerminalRefusal }
  | { confirmed: false; reason: 'declined' }

function askAtTerminal(question: string): Promise<string> {
  return new Promise<string>(resolve => {
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true })
    rl.question(question, a => { resolve(a); rl.close() })
    rl.once('close', () => resolve(''))
  })
}

/** Run `checkOwnerTerminal` and prompt for literal `"yes"`; piped input is never read when the check fails. */
export async function confirmOwner(
  req: Pick<OwnerTerminalRequest, 'what' | 'because' | 'byHand'> & { question: string; io?: OwnerTerminalIO & { ask?: (question: string) => Promise<string> } },
): Promise<OwnerConfirmation> {
  const gate = checkOwnerTerminal({ what: req.what, because: req.because, byHand: req.byHand, io: req.io })
  if (!gate.ok) return { confirmed: false, reason: 'refused', refusal: gate }
  const answer = await (req.io?.ask ?? askAtTerminal)(req.question)
  return answer.trim().toLowerCase() === 'yes' ? { confirmed: true } : { confirmed: false, reason: 'declined' }
}
