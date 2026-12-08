import { appendFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { claimHookDegradationLines, type Plur } from '@plur-ai/core'

/**
 * Remote recall attempt logging and rate-limited degradation header surfacing
 * for hook-inject.
 */

// Remote budget (ms) for the recall leg inside injectHybrid.
export const REMOTE_TIMEOUT_MS = 1500

// One append-only JSONL file per day: O_APPEND writes < PIPE_BUF are atomic
// under POSIX, so concurrent hooks never tear each other's lines.
export const REMOTE_INJECT_LOG_DIR = join(homedir(), '.plur', 'logs')

function remoteInjectLogPath(): string {
  return join(REMOTE_INJECT_LOG_DIR, `remote-inject-${new Date().toISOString().slice(0, 10)}.jsonl`)
}

export interface RemoteAttemptEntry {
  ts: string
  url: string
  outcome:
    | 'ok' | 'http_error' | 'timeout' | 'network_error' | 'bad_response' | 'oversize'
    | 'unreachable' | 'auth_expired' | 'forbidden' | 'rate_limited' | 'unsupported'
    | 'skipped_cooldown' | 'client_slow' | 'misconfigured'
  ms: number
  http?: number
  engrams?: number
  detail?: string
}

export function logRemoteAttempt(entry: RemoteAttemptEntry): void {
  try {
    mkdirSync(REMOTE_INJECT_LOG_DIR, { recursive: true })
    appendFileSync(remoteInjectLogPath(), JSON.stringify(entry) + '\n')
  } catch {
    // The hook must never throw.
  }
}

/**
 * Logs per-host outcomes of the recall leg inside `injectHybrid` and returns
 * rate-limited degradation header lines (printed on state change, then at most
 * once per 4h per host; skipped_cooldown/unsupported never print).
 */
export function surfaceRemoteOutcomes(plur: Plur): string[] {
  try {
    const outcomes = plur.remoteStoreStatus()
    if (outcomes.length === 0) return []
    for (const o of outcomes) {
      logRemoteAttempt({
        ts: new Date().toISOString(),
        url: o.host,
        outcome: o.status,
        ms: o.ms ?? 0,
        engrams: o.count ?? 0,
      })
    }
    return claimHookDegradationLines(outcomes, { statePath: plur.remoteHealthStatePath() })
  } catch {
    return [] // surfacing must never break the prompt
  }
}
