/**
 * Bounded outbox flush for session-end/stop hooks, under tight harness timeouts
 * (docs/runbooks/hook-timeouts.md). It:
 * - is skipped with no store load when the store file has no queued write;
 * - is bounded (`flushOutbox({ timeoutMs })` plus an outer timer; an interrupted
 *   merge-back loses nothing locally, at worst a re-push next time);
 * - never throws: errors go to stderr and entries stay queued.
 * `PLUR_HOOK_OUTBOX_FLUSH=0` disables it; `PLUR_HOOK_OUTBOX_FLUSH_MS` sets the budget
 * (keep it below the harness budget minus process start).
 */
import { plurRoot } from '@plur-ai/core'
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { FolderPolicy, Plur } from '@plur-ai/core'
// Type-only: the engine is loaded lazily below, so a hook with nothing queued
// never pays the import of @plur-ai/core (Cursor's stop hook fires every turn).
import type { GlobalFlags } from '../plur.js'

/** Default network budget per harness, ms — leaves room for node start-up and
 *  the store load inside each harness's hook timeout. */
export const HOOK_OUTBOX_BUDGET_MS = {
  /** Claude Code SessionEnd, installed with a 5s timeout. On a 16k-engram
   *  store a 2.5s budget ran 4.3s end to end (start-up, YAML parse, grace,
   *  exit): too close. */
  claudeSessionEnd: 2_000,
  /** Codex SessionEnd, clamped by Codex to 3s. */
  codexSessionEnd: 1_200,
  /** Cursor stop, installed with a 3s timeout. */
  cursorStop: 1_200,
} as const

/** Extra time the outer timer allows for the local load and merge-back. */
const LOCAL_GRACE_MS = 500

/**
 * Cursor's stop hook fires on EVERY turn. With writes queued behind a dead
 * store, flushing on each one would load the store and spend the budget every
 * turn for no gain, so that hook retries at most once per interval. Session-end
 * hooks fire once and are not throttled.
 */
export const CURSOR_STOP_MIN_INTERVAL_MS = 5 * 60_000

function throttleMarker(root: string, hook: string): string {
  return join(root, 'cache', `${hook}.outbox-flush`)
}

/** True when a flush from this hook ran less than `minIntervalMs` ago. */
function recentlyFlushed(root: string, hook: string, minIntervalMs: number): boolean {
  try {
    const age = Date.now() - statSync(throttleMarker(root, hook)).mtimeMs
    // A marker dated in the future (clock skew, a restored backup) would
    // otherwise suppress the flush until the clock caught up: treat it as
    // expired.
    return age >= 0 && age < minIntervalMs
  } catch {
    return false
  }
}

function markFlushed(root: string, hook: string): void {
  try {
    mkdirSync(join(root, 'cache'), { recursive: true })
    writeFileSync(throttleMarker(root, hook), new Date().toISOString())
  } catch { /* a missed throttle only costs one extra flush */ }
}

function storeRoot(flags: GlobalFlags): string {
  // `||`, not `??`: an empty PLUR_PATH (or --path "") means unset, as it does
  // for createPlur and the other hook readers; `??` would resolve
  // `./engrams.yaml` in the current directory.
  return plurRoot(flags.path)
}

const SCAN_CHUNK_BYTES = 64 * 1024
const SCAN_OVERLAP_BYTES = 32
const LEGACY_OUTBOX_MARKERS = [
  Buffer.from('_outbox', 'utf8'),
  Buffer.from('_retireRemote', 'utf8'),
] as const

/**
 * Scan a file in 64 KB chunks with a 32-byte overlap so markers spanning a
 * chunk boundary are detected without loading multi-MB stores into a V8 string.
 * Stops immediately on the first match.
 */
function fileContainsAnyMarker(filePath: string, markers: readonly Buffer[]): boolean {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(SCAN_OVERLAP_BYTES + SCAN_CHUNK_BYTES)
    let carry = 0
    for (;;) {
      const n = readSync(fd, buf, carry, SCAN_CHUNK_BYTES, null)
      if (n <= 0) return false
      const windowEnd = carry + n
      const view = buf.subarray(0, windowEnd)
      for (const marker of markers) {
        if (view.indexOf(marker) !== -1) return true
      }
      if (windowEnd >= SCAN_OVERLAP_BYTES) {
        buf.copy(buf, 0, windowEnd - SCAN_OVERLAP_BYTES, windowEnd)
        carry = SCAN_OVERLAP_BYTES
      } else {
        carry = windowEnd
      }
    }
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore close errors */ }
    }
  }
}

/**
 * Could this store have queued writes? Cheap on purpose: no YAML parse, no
 * engine. A queued write is an entry of `outbox.yaml`, or, left by an older
 * version, `structured_data._outbox` inside `engrams.yaml`. Neither there: the
 * outbox is empty. Otherwise "maybe", and the flush decides.
 */
export function outboxMayHaveEntries(root: string): boolean {
  try {
    const outboxPath = join(root, 'outbox.yaml')
    if (existsSync(outboxPath) && !/^entries: \[\]$/m.test(readFileSync(outboxPath, 'utf8'))) {
      return true
    }
    const engramsPath = join(root, 'engrams.yaml')
    return existsSync(engramsPath) && fileContainsAnyMarker(engramsPath, LEGACY_OUTBOX_MARKERS)
  } catch {
    return false
  }
}

function budgetFromEnv(fallback: number): number {
  const raw = process.env.PLUR_HOOK_OUTBOX_FLUSH_MS
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

export interface HookFlushOutcome {
  ran: boolean
  flushed?: number
  failed?: number
  deferred?: number
  /** needs_action entries the flush did not dial (daily back-off). */
  held?: number
  timed_out?: boolean
  error?: string
}

/**
 * Retry queued remote writes within `budgetMs`. Never throws.
 *
 * @param hook - name used in stderr lines, e.g. "hook-session-end".
 * @param plur - reuse an engine the hook already built; otherwise one is built
 *   only after the fast path says there is something to flush.
 * @param minIntervalMs - skip when this hook flushed this store more recently.
 */
export async function flushOutboxForHook(
  flags: GlobalFlags,
  opts: {
    hook: string; budgetMs: number; plur?: Plur; minIntervalMs?: number
    /**
     * The folder the hook's payload names, and its decision: the flush runs
     * bound to it, so in a remote-only folder only that folder's saves move.
     * Without it, createPlur binds to the process folder.
     */
    folder?: { dir: string; policy: FolderPolicy }
  },
): Promise<HookFlushOutcome> {
  try {
    if (process.env.PLUR_HOOK_OUTBOX_FLUSH === '0') return { ran: false }
    const root = storeRoot(flags)
    if (!outboxMayHaveEntries(root)) return { ran: false }
    if (opts.minIntervalMs && recentlyFlushed(root, opts.hook, opts.minIntervalMs)) return { ran: false }
    if (opts.minIntervalMs) markFlushed(root, opts.hook)

    const budgetMs = budgetFromEnv(opts.budgetMs)
    // The outer deadline starts before the engine is built and the flush is
    // called: on a large store the flush parses engrams.yaml synchronously
    // (about 3s at 29MB, 16k engrams), and a timer armed after that would let
    // the hook run budget + parse.
    let timer: NodeJS.Timeout | undefined
    const outer = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), budgetMs + LOCAL_GRACE_MS)
    })
    try {
      const plur = opts.plur ?? (await import('../plur.js')).createPlur(flags)
      if (opts.folder) plur.bindFolderPolicy(opts.folder.dir, opts.folder.policy)
      const flush = plur.flushOutbox({ timeoutMs: budgetMs })
      // Observed either way, so a rejection after the outer timer won is not an
      // unhandled rejection that takes the process down with a non-zero exit.
      flush.catch(() => {})
      const result = await Promise.race([flush, outer])
      if (result === 'timeout') {
        process.stderr.write(
          `[plur] ${opts.hook}: outbox flush still running after ${budgetMs + LOCAL_GRACE_MS}ms — `
          + 'not waiting for it. Queued writes stay queued and retry next time.\n',
        )
        return { ran: true, timed_out: true }
      }
      // `held` counts too: when every entry is held back, nothing else moves,
      // and staying silent would hide that.
      const held = result.held ?? 0
      if (result.flushed > 0 || result.failed > 0 || result.deferred > 0 || result.skipped > 0 || held > 0) {
        process.stderr.write(
          `[plur] ${opts.hook}: outbox — ${result.flushed} delivered, ${result.failed} failed, `
          + `${result.deferred} left for next time, ${result.skipped} skipped (host paused)`
          + (held > 0 ? `, ${held} held back (needs action — run \`plur outbox\`)` : '')
          // Say why, instead of a bare "left for next time".
          + (result.expired_warnings?.some(w => w.includes('push claim could not be recorded'))
            ? '; a push claim could not be recorded on this machine (run `plur outbox`)'
            : '')
          + '.\n',
        )
      }
      return { ran: true, flushed: result.flushed, failed: result.failed, deferred: result.deferred, held }
    } finally {
      if (timer) clearTimeout(timer)
    }
  } catch (err) {
    const message = (err as Error)?.message ?? String(err)
    process.stderr.write(`[plur] ${opts.hook}: outbox flush failed, writes stay queued: ${message}\n`)
    return { ran: true, error: message }
  }
}
