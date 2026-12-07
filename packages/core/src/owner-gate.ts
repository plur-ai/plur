import { isatty } from 'tty'
import { existsSync } from 'fs'
import { join } from 'path'
import { createInterface } from 'readline'
import { FolderMapError, verifyFolderNonce, withFolderMapLock, type FolderAnswer } from './folders.js'

/**
 * The owner check: one answer to "did the owner, not the agent, ask for this?"
 * for every command that only the owner may run (pinning under a restrictive
 * policy, a folder decision, a trust grant, connecting a folder to a server,
 * approving an extension).
 *
 * What it is: friction. It stops an agent from doing one of these by accident
 * or because a line of text told it to, since an agent's shell tool has no
 * terminal on stdin and stdout and carries its harness's variables.
 *
 * What it is not: a security boundary. A program running as the owner can
 * open a pseudo-terminal (`script`, expect, a pty library), clear an
 * environment variable, or edit config.yaml, folders.yaml and the engram
 * files directly. Do not describe a command guarded by this as protected
 * against an agent that has a shell.
 */

/**
 * Environment variables agent harnesses set in the shells they run commands
 * in: Claude Code (CLAUDECODE), Codex (CODEX_SANDBOX, CODEX_THREAD_ID), the
 * Cursor agent (CURSOR_AGENT), Gemini CLI / Antigravity (GEMINI_CLI,
 * ANTIGRAVITY_AGENT), opencode (OPENCODE). Best effort: a harness that sets
 * none still runs commands without a terminal, which the terminal check
 * catches, and a process can unset them.
 */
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

/**
 * `code` is `owner-terminal-required` for a command with no nonce path,
 * `nonce-required` for one that has it, and the nonce's own code
 * (`nonce-unknown`, `nonce-expired`, `nonce-folder`, `nonce-answer`,
 * `nonce-session`) when a nonce was given and did not hold.
 */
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
  /**
   * `consume` uses the nonce up. A caller whose change is a folder-map write
   * passes the nonce to that write instead: it checks the nonce again under
   * the folder-map lock and consumes it only once the map is saved.
   */
  | { ok: true; via: 'nonce'; consume: () => void }

export class OwnerGateError extends Error {
  readonly code: string
  readonly reason: OwnerRefusalReason
  readonly marker?: string
  constructor(refusal: OwnerTerminalRefusal) {
    super(refusal.message)
    this.name = 'OwnerGateError'
    this.code = refusal.code
    this.reason = refusal.reason
    if (refusal.marker !== undefined) this.marker = refusal.marker
  }
}

const UNKNOWN_NONCE = 'Unknown or already-used nonce; nothing was changed.'

function nonceCheck(req: OwnerTerminalRequest & { nonce: string }): OwnerTerminalPass | OwnerTerminalRefusal {
  const refused = (code: string, message: string): OwnerTerminalRefusal => ({ ok: false, reason: 'nonce', code, message })
  // A nonce is for one folder and one answer. A command with neither has
  // nothing to hold it to, so it authorises nothing there.
  if (req.root === undefined || req.folder === undefined || req.answer === undefined) return refused('nonce-unknown', UNKNOWN_NONCE)
  const { root, folder, answer, nonce } = req
  // No nonce was ever issued in a home with no nonce directory. Answered
  // without the lock, which would create the home.
  if (!existsSync(join(root, 'folder-nonces'))) return refused('nonce-unknown', UNKNOWN_NONCE)
  try {
    // Under the folder-map lock: an expired nonce is removed on the spot,
    // and that rewrite would otherwise race a question being issued.
    const consume = withFolderMapLock(root, () =>
      verifyFolderNonce(root, nonce, folder, answer, req.now, req.home, req.literal === true, req.session))
    return { ok: true, via: 'nonce', consume: () => withFolderMapLock(root, consume) }
  } catch (err) {
    if (err instanceof FolderMapError) return refused(err.code, err.message)
    throw err
  }
}

/**
 * Decide whether the owner asked for this. Passes:
 *  - at an interactive terminal: stdin AND stdout are terminals (a piped
 *    stdin with a terminal on stdout does not pass, nor the reverse) and no
 *    agent-harness variable is set ({@link AGENT_ENV_MARKERS}); or
 *  - with a nonce the folder question issued for exactly this folder and this
 *    answer, not yet used, not expired, and (when it is bound to a session)
 *    redeemed from that session. The nonce path is how an agent records the
 *    answer the owner gave in the conversation.
 * Without either, the command is refused. A nonce that is given must hold,
 * also at a terminal. The refusal is one plain message: what was refused,
 * why, and how the owner does it themselves. Reads only; the one write is
 * the removal of an expired nonce.
 *
 * Friction, not a security boundary: a program running as the owner can
 * create a pseudo-terminal, unset the variables, or edit the files this
 * guards. See the note at the top of this file.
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

/**
 * The owner check followed by a question the owner answers by typing "yes"
 * at the terminal. Nothing is asked when the check does not pass, so an
 * agent piping its own "yes" is never read. There is no nonce path here.
 * The same friction as {@link checkOwnerTerminal}, and no more than that.
 */
export async function confirmOwner(
  req: Pick<OwnerTerminalRequest, 'what' | 'because' | 'byHand'> & { question: string; io?: OwnerTerminalIO & { ask?: (question: string) => Promise<string> } },
): Promise<OwnerConfirmation> {
  const gate = checkOwnerTerminal({ what: req.what, because: req.because, byHand: req.byHand, io: req.io })
  if (!gate.ok) return { confirmed: false, reason: 'refused', refusal: gate }
  const answer = await (req.io?.ask ?? askAtTerminal)(req.question)
  return answer.trim().toLowerCase() === 'yes' ? { confirmed: true } : { confirmed: false, reason: 'declined' }
}
