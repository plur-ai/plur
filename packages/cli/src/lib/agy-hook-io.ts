import { readFileSync, writeFileSync } from 'fs'
import { createHash } from 'crypto'
import { createHookSessionStore } from './hook-session-store.js'
import { readRegularBufferSlice, readRegularSlice } from './hook-query.js'
import { sessionDirTrusted } from './hook-runtime.js'
import { readStdinJson, runCodexHook, injectWithFallback, isPlurSessionStartTool } from './codex-hook-io.js'

/**
 * Helpers for the hook-agy-* commands (Antigravity CLI):
 *   - stdin is camelCase protojson; injection is `{"injectSteps":[{"ephemeralMessage": ...}]}`.
 *   - PreToolUse verdicts are a FLAT `{decision, reason}`; allow/ask/force_ask/deny.
 *   - NO session-start event; PreInvocation fires before EVERY model call, so
 *     injection dedupes per user turn itself (see `lastUserInput()`).
 *   - Timeouts in seconds; exit 0 = parse stdout, 2 = block, else warning. No trust gate.
 * Sentinels live in their own directory, separate from other harnesses' hooks.
 */

export { readStdinJson, runCodexHook as runAgyHook, injectWithFallback, isPlurSessionStartTool }

const agyStore = createHookSessionStore('plur-agy-sessions')

/** Test seam — the directory agy sentinels live in. */
export function agySessionDir(): string {
  return agyStore.dir()
}

/** Antigravity sends `conversationId` (camelCase) on every hook event. */
export function agyConversationId(input: Record<string, unknown>): string {
  const id = String(input.conversationId ?? '')
  if (!id) {
    process.stderr.write(
      '[plur] agy hook: no conversationId in hook payload — skipping (memory ' +
      'injection/enforcement inactive for this event). Run `plur doctor` if this persists.\n',
    )
  }
  return id
}

export function agySentinelPath(conversationId: string): string {
  return agyStore.sentinelPath(conversationId)
}

export function agyCounterPath(conversationId: string, name: string): string {
  return agyStore.counterPath(conversationId, name)
}

export function agyMarkSessionStarted(conversationId: string): void {
  agyStore.markStarted(conversationId)
}

export function agyIsSessionStarted(conversationId: string): boolean {
  return agyStore.isStarted(conversationId)
}

/**
 * Distinct per-caller counter via `ticketCounter`; racing hooks never lose an
 * increment, and an unpersistable counter reports itself as exceeded (fail open).
 */
export function agyIncrementCounter(path: string): number {
  return agyStore.increment(path)
}

// ── Per-turn injection cache ────────────────────────────────────────────────

/** Stable identity for a user message's text. 16 hex chars of sha256 is ample for same-vs-different. */
export function agyTextHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

export interface AgyTurnCache {
  /** The conversation this cache belongs to — REQUIRED on read. */
  conversationId: string
  step: number
  textHash: string
  message: string
  /** Byte offset of the turn's USER_INPUT line in the transcript. */
  offset?: number
  /**
   * The folder mode the message was recalled under: a message cached under
   * another mode is never replayed in a remote-only folder.
   */
  mode?: string
  /** The folder's scope when the message was cached. */
  scope?: string
}

/**
 * Read this conversation's turn cache, or null.
 * Validates the embedded `conversationId` so sanitized-path collisions cannot
 * leak another conversation's recalled memory, and vets the directory on read.
 */
export function readAgyTurnCache(conversationId: string): AgyTurnCache | null {
  if (!sessionDirTrusted(agyStore.dir())) return null
  try {
    const raw = JSON.parse(readFileSync(agyCounterPath(conversationId, 'turncache'), 'utf8')) as Partial<AgyTurnCache>
    if (raw.conversationId !== conversationId) return null
    if (typeof raw.step !== 'number' || !Number.isSafeInteger(raw.step) || typeof raw.message !== 'string') return null
    return {
      conversationId,
      step: raw.step,
      textHash: typeof raw.textHash === 'string' ? raw.textHash : '',
      message: raw.message,
      ...(typeof raw.offset === 'number' && Number.isSafeInteger(raw.offset) ? { offset: raw.offset } : {}),
      ...(typeof raw.mode === 'string' ? { mode: raw.mode } : {}),
      ...(typeof raw.scope === 'string' ? { scope: raw.scope } : {}),
    }
  } catch {
    return null // missing, torn, or corrupt — degrade to a fresh recall
  }
}

export function writeAgyTurnCache(cache: AgyTurnCache): void {
  if (!agyStore.ensureDir()) return // fail open — the turn re-recalls instead of replaying
  try {
    writeFileSync(agyCounterPath(cache.conversationId, 'turncache'), JSON.stringify(cache), { mode: 0o600 })
  } catch { /* same trade */ }
}

export function cleanupStaleAgySessionFiles(now: number = Date.now(), dir?: string): void {
  agyStore.sweep(now, dir)
}

// ── Transcript access ───────────────────────────────────────────────────────

export interface AgyUserInput {
  stepIndex: number
  text: string
  /**
   * Absolute byte offset of this USER_INPUT line in the transcript. The
   * transcript is append-only JSONL, so a later user message always sits at a
   * larger offset — a turn identity that survives a missing `step_index`
   * (which collapses to -1) and an identical re-sent text (same hash), so
   * "yes" … "yes" are two turns.
   */
  offset: number
  /**
   * True when the WHOLE transcript was read and this is its only user message
   * — i.e. the conversation's genuine first turn.
   */
  firstInTranscript: boolean
}

/**
 * Never read more than this much transcript. Past the cap, read only the
 * trailing window through `readRegularBufferSlice` (O_NONBLOCK FIFO-safe).
 */
const TRANSCRIPT_READ_CAP = 4 * 1024 * 1024

/**
 * The most recent user message in an Antigravity transcript (`transcriptPath`,
 * JSONL), since PreInvocation's payload carries no prompt text. User turns have
 * `"type": "USER_INPUT"` with content wrapped in `<USER_REQUEST>…</USER_REQUEST>`.
 * Returns the LAST one, unwrapped, or null when missing/unreadable/absent.
 * Callers treat null as "generic batch or silence", never an error.
 */
export function lastUserInput(transcriptPath: string): AgyUserInput | null {
  const slice = readRegularBufferSlice(transcriptPath, TRANSCRIPT_READ_CAP, true)
  if (!slice) return null
  const { buf: raw, base, cut } = slice
  const whole = !cut
  let found: AgyUserInput | null = null
  let userTurns = 0
  // Walk lines on the BYTES so each line's offset is exact (a torn UTF-8
  // sequence at the window start cannot shift the offsets after it).
  let start = 0
  while (start < raw.length) {
    let end = raw.indexOf(0x0a, start)
    if (end < 0) end = raw.length
    const lineOffset = base + start
    const line = raw.subarray(start, end).toString('utf8')
    start = end + 1
    if (!line.includes('"USER_INPUT"')) continue // cheap pre-filter before JSON.parse
    try {
      const d = JSON.parse(line) as { type?: string; step_index?: number; content?: string }
      if (d.type !== 'USER_INPUT' || typeof d.content !== 'string') continue
      const text = d.content
        .replace(/^\s*<USER_REQUEST>\s*/i, '')
        .replace(/\s*<\/USER_REQUEST>\s*$/i, '')
        .trim()
      if (text) {
        userTurns++
        found = { stepIndex: d.step_index ?? -1, text, offset: lineOffset, firstInTranscript: false }
      }
    } catch { /* partial line mid-write — skip */ }
  }
  if (found) found.firstInTranscript = whole && userTurns === 1
  return found
}

/** Emit a PreInvocation result injecting one ephemeral system message. */
export function emitInjectSteps(ephemeralMessage: string): void {
  process.stdout.write(JSON.stringify({ injectSteps: [{ ephemeralMessage }] }))
}

/**
 * Antigravity's Stop payload carries no reply text, so read it from the
 * transcript the payload points at: every MODEL `PLANNER_RESPONSE` step with
 * text content after the last USER_INPUT step, joined. Format observed on
 * agy 1.1.22; like `lastUserInput`, any read or parse failure is "no reply",
 * never an error. Reads at most the trailing 4MB.
 */
export function agyReplySinceLastUser(transcriptPath: string): string {
  if (!transcriptPath) return ''
  const slice = readRegularSlice(transcriptPath, TRANSCRIPT_READ_CAP, true)
  if (!slice || !slice.text) return ''
  let parts: string[] = []
  for (const line of slice.text.split('\n')) {
    if (!line.trim()) continue
    try {
      const d = JSON.parse(line) as { type?: string; source?: string; content?: unknown }
      if (d.type === 'USER_INPUT') { parts = []; continue }
      if (d.source === 'MODEL' && d.type === 'PLANNER_RESPONSE' && typeof d.content === 'string' && d.content.trim()) {
        parts.push(d.content)
      }
    } catch { /* torn line — skip */ }
  }
  return parts.join('\n')
}
