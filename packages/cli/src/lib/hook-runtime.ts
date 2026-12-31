import {
  readFileSync,
  lstatSync,
  openSync,
  writeSync,
  closeSync,
  constants as fsConstants,
} from 'fs'
import { randomBytes } from 'crypto'
import { contextPayload } from './hook-host.js'
import { exitWhenStoreIdle, EXIT_LOCK_WAIT_MS } from './store-lock-exit.js'
import { withDeadline, DEADLINE_MISSED, ensurePrivateDir } from '@plur-ai/core'

/**
 * Shared fail-open runtime, stdout emitters, file/counter primitives, and
 * hybrid-with-BM25-fallback injection shared across all editor hooks.
 */

/**
 * Create and vet a hook session folder. False when it cannot be trusted;
 * writers then keep nothing and the hook goes on. Our own folder with a loose
 * mode is an older install's, and is tightened.
 */
export function ensureSessionDir(dir: string): boolean {
  return ensurePrivateDir(dir, { tightenWritable: true })
}

/** May files be deleted there, and may its contents be believed. */
export { isOwnDir as sessionDirSafeToSweep, isPrivateDir as sessionDirTrusted } from '@plur-ai/core'

/**
 * Create-or-overwrite a small state file WITHOUT following a symlink at the
 * final path component (O_NOFOLLOW), mode 0600. For state files that live
 * directly in a shared tmpdir (the Claude Code sentinel), where a planted
 * `plur-session-<id>` symlink would otherwise make writeFileSync truncate
 * whatever it points at. Returns false instead of throwing; callers fail open.
 */
export function writeFileNoFollow(path: string, data: string): boolean {
  let fd: number | undefined
  try {
    const noFollow = (fsConstants as Record<string, number>).O_NOFOLLOW ?? 0
    fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | noFollow, 0o600)
    if (data) writeSync(fd, data)
    return true
  } catch {
    return false
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch { /* nothing to do */ }
  }
}

/**
 * Does this state file exist AND belong to this user (and is not a symlink)?
 * For the sentinel that lives directly in a shared tmpdir, where any user can
 * create a file of that name.
 */
export function ownFileExists(path: string): boolean {
  try {
    const st = lstatSync(path)
    if (st.isSymbolicLink() || !st.isFile()) return false
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && st.uid !== process.getuid()) return false
    return true
  } catch {
    return false
  }
}

/**
 * A counter that hands every caller a DISTINCT value: each caller appends one
 * line with a unique token (atomic O_APPEND) and its value is the position of
 * ITS OWN line, so values after n appends are exactly 1..n. Append-then-stat
 * would hand two racers the same value. See PlurSpec/R2CLI.lean §4.
 * Throws on I/O failure — callers keep their fail-open handling.
 */
export function ticketCounter(path: string): number {
  const token = `${process.pid}-${randomBytes(6).toString('hex')}`
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT, 0o600)
  try {
    writeSync(fd, `${token}\n`)
  } finally {
    closeSync(fd)
  }
  const lines = readFileSync(path, 'utf8').split('\n')
  // endsWith, not ===: a file left by an append-a-dot counter has no
  // trailing newline, so our first line reads '....<token>'. Tokens are
  // random, so a suffix match cannot hit someone else's line.
  const idx = lines.findIndex(l => l.endsWith(token))
  if (idx < 0) throw new Error('counter file lost our append')
  return idx + 1
}

/** Is a process with this pid alive? EPERM means alive but not ours. */
export function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

/**
 * Emit a hook result carrying model-visible `hookSpecificOutput.additionalContext`
 * (Claude Code and Codex). `hookEventName` MUST match the firing event; writing
 * nothing at all is always a valid "no opinion" result.
 */
export function emitHookSpecificOutput(
  hookEventName: string,
  additionalContext: string,
  shouldSkip?: () => boolean,
): void {
  if (shouldSkip?.()) return
  process.stdout.write(JSON.stringify(contextPayload(hookEventName, additionalContext)))
}

/**
 * {@link emitHookSpecificOutput}, resolved once the write reached stdout (false
 * when it failed or was skipped). Markers and pin deliveries are recorded only
 * after this resolves true (#2001).
 */
export function emitConfirmed(
  hookEventName: string,
  additionalContext: string,
  shouldSkip?: () => boolean,
): Promise<boolean> {
  if (shouldSkip?.()) return Promise.resolve(false)
  return new Promise(resolve => {
    try {
      process.stdout.write(
        JSON.stringify(contextPayload(hookEventName, additionalContext)),
        err => resolve(!err),
      )
    } catch {
      resolve(false)
    }
  })
}

/**
 * Run a fail-open hook body and guarantee the process ends with exit code 0.
 * Harnesses discard output on a non-zero exit (and on PreToolUse exit 2 blocks
 * the tool), so any crash must not leak into the exit code. Catch everything,
 * report to stderr (never stdout), flush, wait bounded for store idle, and exit 0.
 */
export async function runFailOpenHook(
  name: string,
  body: () => Promise<void>,
): Promise<void> {
  try {
    await body()
  } catch (err: unknown) {
    process.stderr.write(`[plur] ${name} failed: ${(err as Error)?.message ?? 'unknown error'}\n`)
  }
  // Flush before exiting: process.exit() truncates a pipe that has buffered
  // writes pending, which would turn our valid JSON into a parse error —
  // the same failure by a different route.
  await new Promise<void>((resolve) => {
    if (process.stdout.write('')) resolve()
    else process.stdout.once('drain', () => resolve())
  })

  // The force-exit is the whole point of this wrapper, so it cannot be
  // conditional on anything a user's environment might set by accident.
  // Tests, which call run() in-process, would take the whole runner down
  // with it — hence one explicit, purpose-named opt-out rather than
  // sniffing for a test runner.
  //
  // Not while this process may be inside a store write: a missed
  // hybrid deadline leaves that search running, and it records its injection
  // under `engrams.yaml.lock`. Exiting mid-acquire leaves an empty lock that
  // stalls every later writer for 60s. Bounded, and free when the store is idle.
  const noExit = process.env.PLUR_HOOK_NO_EXIT === '1'
  await exitWhenStoreIdle(EXIT_LOCK_WAIT_MS, noExit ? () => { process.exitCode = 0 } : () => process.exit(0))
}

/**
 * Is hybrid injection allowed? Default YES (see injectWithFallback for why
 * it is worth its cost).
 *
 * `PLUR_HOOK_HYBRID=0` forces BM25 — the escape hatch if the native embedder
 * runtime crashes on teardown or on a machine where the embedder is unavailable.
 * `PLUR_CODEX_HYBRID` is honoured as an alias. "Off" accepts the obvious
 * spellings — an escape hatch someone reaches for mid-incident must not fail on
 * `false` vs `0`.
 */
export function hybridEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PLUR_HOOK_HYBRID ?? env.PLUR_CODEX_HYBRID
  if (raw === undefined) return true
  const v = raw.trim().toLowerCase()
  return !(v === '0' || v === 'false' || v === 'off' || v === 'no')
}

/** Soft deadline for the hybrid leg before falling back to BM25. Override for tests/slow machines. */
export const HYBRID_DEADLINE_MS =
  parseInt(process.env.PLUR_HOOK_HYBRID_DEADLINE_MS ?? process.env.PLUR_CODEX_HYBRID_DEADLINE_MS ?? '', 10) || 8_000

export interface InjectOutcome<R> {
  result: R
  mode: 'hybrid' | 'bm25'
}

/**
 * H14: the mode the turn really got. `InjectOutcome.mode` names the leg that
 * won the race; a hybrid leg can still come back degraded (core's result
 * `mode: 'hybrid-degraded'`, keyword matching only), which this reports.
 */
export function effectiveInjectMode(outcome: { mode: 'hybrid' | 'bm25'; result: unknown }): string {
  const resultMode = (outcome.result as { mode?: unknown } | null)?.mode
  if (outcome.mode === 'hybrid' && typeof resultMode === 'string' && resultMode !== 'hybrid') return resultMode
  return outcome.mode
}

/** H14: told when the hybrid leg fails — at once (`failed`) or after losing the race to the fallback (`late`). */
export interface InjectFallbackHooks {
  onHybridError?: (message: string, phase: 'failed' | 'late') => void
}

/** The two inject entry points this helper races, structurally typed so `Plur` satisfies it. */
export interface Injectable<O, R> {
  inject: (task: string, opts: O) => Promise<R>
  injectHybrid: (task: string, opts: O) => Promise<R>
}

/** How much earlier than the race deadline core is told to finish. */
export const CORE_DEADLINE_MARGIN_MS = 750

/**
 * Inject with hybrid search, falling back to BM25 if hybrid misses a soft deadline.
 * Hybrid matters most on vague, low-keyword prompts, where it diverges from
 * BM25 most. The deadline exists because harnesses kill a hook at its timeout, and
 * a killed hook injects NOTHING; the race bounds the worst case at deadline + BM25.
 * The abandoned hybrid promise is harmless: `runFailOpenHook` force-exits afterwards.
 */
export async function injectWithFallback<O, R>(
  plur: Injectable<O, R>,
  task: string,
  opts: O,
  deadlineMs: number = HYBRID_DEADLINE_MS,
  hooks: InjectFallbackHooks = {},
): Promise<InjectOutcome<R>> {
  if (!hybridEnabled()) return { result: await plur.inject(task, opts), mode: 'bm25' }

  // The hybrid search is not cancelled when it misses the deadline: it keeps
  // running on the same thread as the BM25 fallback. Past the deadline the
  // two race, so a hybrid ranking that is nearly done is not thrown away for
  // a fallback that competes with it for the thread and may not finish
  // before the hook's own limit.
  let late: Promise<InjectOutcome<R>> | null = null
  // Whichever search loses reached nobody, so it records nothing (#1394).
  const losesTo = { hybrid: new AbortController(), fallback: new AbortController() }
  const cancellable = (o: O, c: AbortController): O => (o && typeof o === 'object' ? { ...(o as object), signal: c.signal } as O : o)
  try {
    // Core is told when the race needs its answer, for the best-effort
    // injection counter only (a whole-file write on YAML stores): it is then
    // not started too close to the deadline, so a finished ranking is not lost
    // to it. The search itself is NOT bounded — a hybrid search that misses
    // the race keeps running, which the background cache build relies on.
    // A race shorter than the margin has no meaningful earlier point to share.
    const coreOpts = (deadlineMs > CORE_DEADLINE_MARGIN_MS && opts && typeof opts === 'object'
      && !('bookkeeping_deadline_at' in (opts as object)))
      ? { ...(opts as object), bookkeeping_deadline_at: Date.now() + deadlineMs - CORE_DEADLINE_MARGIN_MS } as O
      : opts
    const hybridSearch = plur.injectHybrid(task, cancellable(coreOpts, losesTo.hybrid))
    const raced = await withDeadline(hybridSearch, deadlineMs)
    if (raced !== DEADLINE_MISSED) return { result: raced, mode: 'hybrid' }
    // A late failure must not win the race: it yields to the fallback. Its
    // message still goes to the caller (H14), so it is not lost.
    late = hybridSearch.then(
      (result): InjectOutcome<R> => { losesTo.fallback.abort(); return { result, mode: 'hybrid' } },
      (err: unknown) => {
        try { hooks.onHybridError?.((err as Error)?.message ?? String(err), 'late') } catch { /* diagnostics only */ }
        return new Promise<never>(() => { /* yield to BM25 */ })
      },
    )
    process.stderr.write(
      `[plur] hybrid injection exceeded ${deadlineMs}ms — falling back to BM25 for this turn. ` +
      'If this is routine, raise PLUR_HOOK_HYBRID_DEADLINE_MS — and keep it below your ' +
      'harness hook timeout (Codex 25s, Antigravity 20s), or the hook gets killed and injects nothing.\n',
    )
  } catch (err: unknown) {
    // A hybrid-specific failure (embedder unavailable, index mid-rebuild) must
    // not cost the turn its memory — BM25 needs neither.
    try { hooks.onHybridError?.((err as Error)?.message ?? String(err), 'failed') } catch { /* diagnostics only */ }
    process.stderr.write(
      `[plur] hybrid injection failed (${(err as Error)?.message ?? 'unknown'}) — using BM25.\n`,
    )
  }
  // Racing a still-running hybrid search, the fallback writes nothing: its
  // best-effort injection counter is skipped (a deadline already reached), so
  // whichever result the hook keeps, no store write of the loser can be cut
  // off at exit and leave a stale lock behind.
  const fallbackOpts = (late && opts && typeof opts === 'object')
    ? { ...(opts as object), bookkeeping_deadline_at: Date.now() } as O
    : opts
  const fallback = plur.inject(task, cancellable(fallbackOpts, losesTo.fallback))
    .then((result): InjectOutcome<R> => { losesTo.hybrid.abort(); return { result, mode: 'bm25' } })
  return late ? Promise.race([late, fallback]) : fallback
}
