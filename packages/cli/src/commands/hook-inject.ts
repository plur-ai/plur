import { existsSync, writeFileSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { type GlobalFlags } from '../plur.js'
import { checkpointRoot } from './hook-learn-check.js'
import { hookFolderPolicy, payloadDir, folderAskOnce, createAskPlur } from '../lib/folder-gate.js'
import {
  memoryOffNotice, plurRoot, linkSession, sweepSessionFiles, skippedStoreNotice,
  formatPinOverflowLine, formatPendingPinRequestsLine, detectCorrectionPrompt,
  hookSessionKey, hookSessionKeys, type FolderPolicy, type Plur,
} from '@plur-ai/core'
import {
  hybridEnabled, effectiveInjectMode, emitHookSpecificOutput, emitConfirmed, pidAlive,
  type InjectFallbackHooks,
} from '../lib/hook-runtime.js'
import { exitWhenStoreIdle, EXIT_LOCK_WAIT_MS } from '../lib/store-lock-exit.js'
import { recordInjected } from '../lib/auto-rate.js'
import { recordHookRun, recordHookNote, type HookNote } from '../lib/hook-runs.js'
import { hookSessionDir, readSessionTask, SESSION_TASK_MAX_CHARS, writeSessionTask, writeStateFile } from '../lib/session-task.js'
import { readPinMarker, bumpPinEpoch, recordPinsDelivered, pinContext, isEpochBumpStart, overflowOf, resultHasPins } from '../lib/pin-marker.js'
import { readHookPayload } from '../lib/stdin.js'
import { prepareHookPlur, buildSessionNotices, formatEngramBody } from '../lib/hook-recall.js'
import {
  HOOK_CEILING_DEFAULT_MS, HOOK_CEILING_MS, takeInjectLock, acquireInjectLock,
  releaseInjectLock, type InjectLockHold,
} from '../lib/hook-lock.js'
import {
  WARM_CEILING_MS, warmMarkerHeld, claimWarmMarker, warmEmbeddingCache, startEmbeddingWarmup,
} from '../lib/embedding-warmup.js'
import { processDeferredWrapups } from '../lib/deferred-wrapup.js'
import { REMOTE_TIMEOUT_MS, surfaceRemoteOutcomes } from '../lib/hook-remote-log.js'
import {
  EVENT_HYBRID_DEADLINE_DEFAULT_MS, EVENT_CEILING_DEFAULT_MS, EVENT_WATCHDOG_LOCK_WAIT_MS,
  EVENT_MODEL_CHECK_MS, EVENT_HYBRID_DEADLINE_MS, EVENT_CEILING_MS, eventWatchdogBudgetMs,
  planEventRetrieval, eventInjectOptions, sessionInjectTrigger, injectForHook, ABANDONED_HYBRID_WAIT_MS,
  settleWithin, extractEventTask, eventSearchQuery, hookAgent, hookQueryContext, type EventRetrievalPlan,
} from '../lib/hook-event-plan.js'

export {
  type InjectLockHold, takeInjectLock, acquireInjectLock, releaseInjectLock,
  HOOK_CEILING_DEFAULT_MS, pidAlive, processDeferredWrapups,
  WARM_CEILING_MS, warmMarkerHeld, claimWarmMarker,
  EVENT_HYBRID_DEADLINE_DEFAULT_MS, EVENT_CEILING_DEFAULT_MS, EVENT_WATCHDOG_LOCK_WAIT_MS,
  EVENT_MODEL_CHECK_MS, eventWatchdogBudgetMs, type EventRetrievalPlan, planEventRetrieval,
  eventInjectOptions, sessionInjectTrigger, injectForHook, ABANDONED_HYBRID_WAIT_MS, settleWithin,
}

/**
 * plur hook-inject — Claude Code UserPromptSubmit / SessionStart(compact) /
 * PreToolUse / SubagentStart orchestrator.
 */

export const WATCHDOG_LOCK_WAIT_MS = 3_000
const NO_CONTEXT_EVENTS = new Set(['PostCompact'])
const REMINDER_INTERVAL_MS = 10 * 60 * 1000
const MAX_INJECT_ATTEMPTS = 2

/** Per-invocation state replacing module-level mutable globals; a run stopped by the watchdog never prints or marks started. */
interface HookRunContext {
  stopping: boolean
  runCeilingMs: number
  heldInjectLock: InjectLockHold | null
  abandonedHybrid: Promise<unknown> | null
  storeRoot: string | null
  runFlags: GlobalFlags
  hybridInFlight: boolean
  runStartedAt: number
}

function createRunContext(flags: GlobalFlags, isEvent: boolean): HookRunContext {
  return {
    stopping: false,
    runCeilingMs: isEvent ? EVENT_CEILING_MS : HOOK_CEILING_MS,
    heldInjectLock: null,
    abandonedHybrid: null,
    storeRoot: null,
    runFlags: flags,
    hybridInFlight: false,
    runStartedAt: performance.timeOrigin,
  }
}

/** Always wrap hook context with the event name that fired so Claude Code passes it to the model. */
function claudeHookEventName(input: Record<string, unknown>, opts: { rehydrate: boolean; event: string | null }): string {
  const fromPayload = input.hook_event_name
  if (typeof fromPayload === 'string' && fromPayload.length > 0) return fromPayload
  if (opts.rehydrate) return 'SessionStart'
  if (opts.event === 'subagent') return 'SubagentStart'
  if (opts.event) return 'PreToolUse'
  return 'UserPromptSubmit'
}

function sessionKey(input: Record<string, unknown>): string {
  return hookSessionKey(input.session_id)
}

export function correctionReminder(prompt: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.PLUR_INSTRUCTIONS === 'neutral') return null
  const result = detectCorrectionPrompt(prompt)
  if (!result.matched) return null
  return (
    'CORRECTION SIGNAL DETECTED in user message. Phrase(s) matched: ' +
    result.patterns.map(p => `"${p}"`).join(', ') + '\n\n' +
    'BEFORE you continue this task, consider whether the user just stated a ' +
    'durable rule, preference, or correction. If yes, call plur_learn NOW ' +
    'with the rule + rationale, then proceed. Acknowledging in prose is not ' +
    'enough — that lesson disappears with context-window compression.\n\n' +
    'Skip if the matched phrase is not actually corrective in this context ' +
    '(e.g. "actually" used as filler, "from now on" used in a non-rule sense).'
  )
}

function promptCorrection(input: Record<string, unknown>): string | null {
  if (claudeHookEventName(input, { rehydrate: false, event: null }) !== 'UserPromptSubmit') return null
  return typeof input.prompt === 'string' ? correctionReminder(input.prompt) : null
}

function sessionDir(): string | null {
  // 0700, owned by this user, never a symlink; null means persist nothing.
  return hookSessionDir()
}

function sessionStatePath(key: string, ext: string): string | null {
  const dir = sessionDir()
  return dir ? join(dir, `${key}.${ext}`) : null
}

/** Current or pre-upgrade session marker path; null when the state dir is refused. */
function readableMarkerPath(input: Record<string, unknown>): string | null {
  const dir = sessionDir()
  if (!dir) return null
  const paths = hookSessionKeys(input.session_id).map(k => join(dir, `${k}.marker`))
  return paths.find(p => existsSync(p)) ?? paths[0]
}

function isReminderDue(key: string): boolean {
  const path = sessionStatePath(key, 'reminded')
  if (!path) return false
  try { return Date.now() - statSync(path).mtimeMs > REMINDER_INTERVAL_MS } catch { return true }
}

function touchReminder(key: string): void {
  // Fail-open: a failing state-dir write never crashes the prompt.
  const path = sessionStatePath(key, 'reminded')
  if (path) try { writeFileSync(path, String(Date.now()), { mode: 0o600 }) } catch { /* fail-open */ }
}

function readAttempts(key: string): number {
  const path = sessionStatePath(key, 'attempts')
  if (!path) return 0
  try { return parseInt(readFileSync(path, 'utf8'), 10) || 0 } catch { return 0 }
}

function markerText(task: string, fields: { sessionId: string; injection?: string }): string {
  return JSON.stringify({ task: task.slice(0, SESSION_TASK_MAX_CHARS), ...fields })
}

function readMarker(marker: string | null): { sessionId?: string; task?: string; raw: string } | null {
  if (!marker) return null
  try {
    const raw = readFileSync(marker, 'utf8')
    try {
      const parsed = JSON.parse(raw) as { sessionId?: unknown; task?: unknown }
      return {
        raw,
        ...(typeof parsed.sessionId === 'string' ? { sessionId: parsed.sessionId } : {}),
        ...(typeof parsed.task === 'string' ? { task: parsed.task } : {}),
      }
    } catch {
      return { raw }
    }
  } catch {
    return null
  }
}

/** Entry point: a watchdog always forces exit before the harness timeout even if the run hangs. */
export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const isRehydrate = args.includes('--rehydrate')
  const eventIdx = args.indexOf('--event')
  const event = eventIdx >= 0 ? args[eventIdx + 1] : null
  if (args.includes('--warm-embeddings')) {
    await warmEmbeddingCache(flags)
    return
  }

  const input = readHookPayload()
  const dir = payloadDir(input)
  const policy = hookFolderPolicy(dir, flags)
  if (policy.mode === 'off') return

  const priorMarker = readableMarkerPath(input)
  if (policy.reason !== 'malformed-map' && policy.reason !== 'resolver-error' && !isRehydrate && !event && !(priorMarker && existsSync(priorMarker))) {
    recordHookRun('claude', flags.path)
  }

  if (policy.mode === 'ask') {
    if (!isRehydrate && !event) await askFolder(input, dir, policy, flags)
    return
  }

  if (isEpochBumpStart(input)) bumpPinEpoch(input.session_id, { notesRoot: flags.path })
  const eventName = claudeHookEventName(input, { rehydrate: isRehydrate, event })
  const off = NO_CONTEXT_EVENTS.has(eventName) ? null : memoryOffNotice(plurRoot(flags.path), sessionKey(input))
  if (off !== null) {
    if (off) await emitConfirmed(eventName, off)
    return
  }

  const ctx = createRunContext(flags, !!event)

  // Watchdog guarantees this process exits even if a run hangs; stopped runs never print or mark.
  const watchdog = setTimeout(() => {
    ctx.stopping = true
    if (ctx.heldInjectLock) releaseInjectLock(ctx.heldInjectLock)
    void exitWhenStoreIdle(event ? EVENT_WATCHDOG_LOCK_WAIT_MS : WATCHDOG_LOCK_WAIT_MS, () => {
      if (!event && ctx.hybridInFlight && ctx.storeRoot) startEmbeddingWarmup(ctx.storeRoot, ctx.runFlags)
      process.exit(0)
    })
  }, Math.max(0, ctx.runStartedAt + ctx.runCeilingMs - Date.now()))
  watchdog.unref()

  const key = sessionKey(input)
  const marker = readableMarkerPath(input)

  if (event) {
    await runEventInjection(ctx, input, key, marker, event, dir, policy, flags)
    return
  }

  if (!isRehydrate && marker && existsSync(marker)) {
    const prompt = input.prompt
    if (typeof prompt === 'string') writeSessionTask(input.session_id, prompt)
    const lines: string[] = []
    if (isReminderDue(key)) {
      touchReminder(key)
      const scopeHint = policy.scope ? ` Use scope "${policy.scope}" for plur_learn calls in this project.` : ''
      lines.push(`[PLUR Memory Reminder] If the user corrected you, stated a preference, or you discovered a pattern — call plur_learn now.${scopeHint} Call plur_session_end with engram_suggestions before the conversation ends.`)
    }
    const correction = promptCorrection(input)
    if (correction) lines.push(correction)
    const hint = skippedStoreNotice(() => createAskPlur(flags), typeof input.session_id === 'string' ? input.session_id : '', dir)
    if (hint) lines.push(hint)
    if (lines.length > 0) emitHookSpecificOutput(claudeHookEventName(input, { rehydrate: false, event: null }), lines.join('\n\n'), () => ctx.stopping)
    return
  }

  // Per-session concurrency guard: lock goes stale after LOCK_STALE_MS so crashes never block prompts forever.
  const lock = takeInjectLock(sessionStatePath(key, 'injecting'))
  const injected = !isRehydrate && lock.status === 'acquired' && marker !== null && existsSync(marker)
  if (injected) releaseInjectLock(lock.hold)
  if (lock.status === 'busy' || injected) {
    const correction = isRehydrate ? null : promptCorrection(input)
    if (correction) await emitConfirmed('UserPromptSubmit', correction, () => ctx.stopping)
    return
  }
  ctx.heldInjectLock = lock.hold ?? null

  try {
    if (!isRehydrate) {
      const attempts = readAttempts(key)
      if (attempts >= MAX_INJECT_ATTEMPTS) {
        await skipCappedSession(ctx, input, key, marker)
        return
      }
      // Always count the attempt BEFORE heavy work so a killed run still counts toward the cap.
      const counter = sessionStatePath(key, 'attempts')
      if (counter) try { writeFileSync(counter, String(attempts + 1)) } catch { /* fail-open */ }
    }
    await injectSession(ctx, input, key, marker, isRehydrate, flags, dir, policy)
  } finally {
    releaseInjectLock(lock.hold)
    ctx.heldInjectLock = null
  }
  await exitIfAbandonedHybrid(ctx, flags)
}

async function runEventInjection(
  ctx: HookRunContext,
  input: Record<string, unknown>,
  key: string,
  marker: string | null,
  event: string,
  dir: string,
  policy: FolderPolicy,
  flags: GlobalFlags,
): Promise<void> {
  const task = extractEventTask(input, event)
  if (!task) return

  const { plur, projectRemote, projectConfig } = prepareHookPlur(flags, dir, policy)
  const label = `[PLUR Memory — ${event}]`
  ctx.storeRoot = plur.storageRoot
  ctx.runFlags = flags

  const eventSessionId = readMarker(marker)?.sessionId
  const pins = pinContext(input, event, plur.injectionBudget())
  const includePinned = pins.include
  const pinEpoch = pins.contextId ? readPinMarker(pins.contextId)?.epoch ?? 0 : 0
  const remoteOnly = !!plur.remoteOnlyFolder()
  const queryContext = hookQueryContext(plur, input, task, true, projectConfig.scope, dir)
  const searchTask = eventSearchQuery(task)
  const eventOpts = {
    ...hookAgent(input),
    ...eventInjectOptions({
      remoteOnly,
      remoteProject: projectRemote.remoteProject,
      scope: projectConfig.scope,
      sessionId: eventSessionId,
      queryContext,
      includePinned,
      configBudget: plur.injectionBudget(),
    }),
  }

  const plan = await planEventRetrieval({
    lockPath: sessionStatePath(key, 'event-hybrid'),
    firstPromptLockPath: sessionStatePath(key, 'injecting'),
    storeRoot: plur.storageRoot,
  })
  ctx.heldInjectLock = plan.hold ?? null

  const eventNote: HookNote = { event, reason: plan.reason, leg: plan.mode }
  const onHybridError: InjectFallbackHooks['onHybridError'] = (message, phase) => {
    eventNote[phase === 'late' ? 'late_hybrid_error' : 'hybrid_error'] = message
    if (eventNote.mode !== undefined) recordHookNote('claude', 'event', eventNote, flags.path)
  }
  let outcome: Awaited<ReturnType<typeof injectForHook<typeof eventOpts, Awaited<ReturnType<Plur['inject']>>>>>
  try {
    outcome = plan.mode === 'hybrid'
      ? await injectForHook(plur, searchTask, eventOpts, EVENT_HYBRID_DEADLINE_MS, {
        onHybridError,
        onHybridInFlight: v => { ctx.hybridInFlight = v },
      })
      : { result: await plur.inject(searchTask, eventOpts), mode: 'bm25', hybrid: null, pending: null }
  } finally {
    if (!(outcome! && outcome.mode === 'bm25' && outcome.hybrid)) {
      releaseInjectLock(plan.hold)
      ctx.heldInjectLock = null
    }
  }

  const { result, mode, hybrid, pending } = outcome
  ctx.abandonedHybrid = (mode === 'bm25' && hybrid) ? hybrid : pending
  eventNote.mode = effectiveInjectMode(outcome)
  eventNote.degraded_reason = result.degraded_reason
  eventNote.embedder_error = result.embedder_error
  recordHookNote('claude', 'event', eventNote, flags.path)
  recordInjected('claude', input.session_id, result.injected_ids)

  const degradation = remoteOnly ? surfaceRemoteOutcomes(plur) : []
  if (result.count > 0 || degradation.length > 0) {
    const parts = [result.directives, result.constraints, result.consider].filter((t): t is string => !!t)
    const delivered = await emitConfirmed(
      claudeHookEventName(input, { rehydrate: false, event }),
      `${label} ${result.count} engrams\n\n${[...degradation, ...parts].join('\n')}`,
      () => ctx.stopping,
    )
    if (delivered && includePinned && pins.record && pins.contextId && resultHasPins(result)) {
      recordPinsDelivered(pins.contextId, pinEpoch, overflowOf(result, plur.injectionBudget()))
    }
  }
  await exitIfAbandonedHybrid(ctx, flags, false)
  releaseInjectLock(plan.hold)
  ctx.heldInjectLock = null
}

/** An event never starts the background embedding warm-up; wait bounded for store idle before exiting. */
async function exitIfAbandonedHybrid(ctx: HookRunContext, flags: GlobalFlags, warmup = true): Promise<void> {
  if (!ctx.abandonedHybrid) return
  const left = () => Math.max(0, ctx.runStartedAt + ctx.runCeilingMs - 1_000 - Date.now())
  const settled = await settleWithin(ctx.abandonedHybrid, Math.min(ABANDONED_HYBRID_WAIT_MS, left()))
  await exitWhenStoreIdle(Math.min(EXIT_LOCK_WAIT_MS, left()), () => {
    if (ctx.heldInjectLock) releaseInjectLock(ctx.heldInjectLock)
    if (warmup && !settled && ctx.hybridInFlight && ctx.storeRoot) startEmbeddingWarmup(ctx.storeRoot, flags)
    process.exit(0)
  })
}

/** Undecided folder: ask once per session (never ppid), with no memories and no store discovery. */
async function askFolder(input: Record<string, unknown>, dir: string, policy: FolderPolicy, flags: GlobalFlags): Promise<void> {
  if (claudeHookEventName(input, { rehydrate: false, event: null }) !== 'UserPromptSubmit') return
  const id = (typeof input.session_id === 'string' && input.session_id) || process.env.CLAUDE_SESSION_ID || ''
  // Asking must not register this folder's .plur store.
  const ask = folderAskOnce({
    dir, policy, sessionId: id, flags, plur: () => createAskPlur(flags),
    prompt: typeof input.prompt === 'string' ? input.prompt : '',
  })
  if (ask) await emitConfirmed('UserPromptSubmit', ask)
}

async function skipCappedSession(
  ctx: HookRunContext, input: Record<string, unknown>, key: string, marker: string | null,
): Promise<void> {
  const task = (typeof input.prompt === 'string' && input.prompt) || 'general session'
  if (marker) writeStateFile(marker, markerText(task, { sessionId: randomUUID(), injection: 'skipped' }))
  touchReminder(key)
  const notice =
    `[PLUR Memory — automatic injection skipped: the last ${MAX_INJECT_ATTEMPTS} attempts in this session did not finish] ` +
    'Call plur_session_start or plur_recall to load memory for this session.'
  const correction = promptCorrection(input)
  await emitConfirmed(
    claudeHookEventName(input, { rehydrate: false, event: null }),
    correction ? `${notice}\n\n${correction}` : notice,
    () => ctx.stopping,
  )
}

/** Project remote/scope settings fail closed on trust; abandoned hybrid searches do not hold the prompt open. */
async function injectSession(
  ctx: HookRunContext, input: Record<string, unknown>, key: string, marker: string | null,
  isRehydrate: boolean, flags: GlobalFlags, dir: string, policy: FolderPolicy,
): Promise<void> {
  const hookEventName = claudeHookEventName(input, { rehydrate: isRehydrate, event: null })
  if (NO_CONTEXT_EVENTS.has(hookEventName)) return

  let task: string
  let pendingMarker: string | null = null
  let newSessionId: string | undefined
  if (isRehydrate) {
    const summary = (input.compact_summary as string) || ''
    let original = readSessionTask(input.session_id)
    if (!original) {
      const m = readMarker(marker)
      if (m) original = m.task || m.raw
    }
    task = original ? `${original} ${summary}` : summary || 'general context rehydration'
  } else {
    task = (input.prompt as string) || 'general session'
    newSessionId = randomUUID()
    pendingMarker = markerText(task, { sessionId: newSessionId })
    writeSessionTask(input.session_id, task)
    touchReminder(key)
    const stateDir = sessionDir()
    if (stateDir) sweepSessionFiles(stateDir)
  }

  // An untrusted .plur.yaml must not choose the session scope the model saves under.
  const { plur, projectRemote, projectConfig, legacyLines } = prepareHookPlur(flags, dir, policy, {
    cleanupLegacy: !isRehydrate,
  })
  ctx.storeRoot = plur.storageRoot
  ctx.runFlags = flags

  const injectSessionId = newSessionId ?? readMarker(marker)?.sessionId
  const pinEpoch = readPinMarker(input.session_id)?.epoch ?? 0
  const queryContext = isRehydrate ? [] : hookQueryContext(plur, input, task, false, projectConfig.scope, dir)
  // Prompt text reaches a team server from an unrelated folder only for a store marked `dial: always`.
  const injectOpts = {
    ...hookAgent(input),
    source: 'hook' as const,
    trigger: sessionInjectTrigger(hookEventName),
    session_event: 'start' as const,
    remote_timeout_ms: REMOTE_TIMEOUT_MS,
    include_pinned: true,
    ...(projectConfig.scope ? { scope: projectConfig.scope } : {}),
    ...(injectSessionId ? { session_id: injectSessionId } : {}),
    ...(projectRemote.remoteProject ? { remote_project: projectRemote.remoteProject } : {}),
    ...(queryContext.length > 0 ? { query_context: queryContext } : {}),
  }

  // Hybrid races a soft deadline; on miss or error, local keyword search serves the turn and never contacts a server.
  const { result, mode, hybrid, pending } = await injectForHook(plur, task, injectOpts, undefined, {
    onHybridInFlight: v => { ctx.hybridInFlight = v },
  })
  recordInjected('claude', input.session_id, result.injected_ids)
  ctx.abandonedHybrid = mode === 'bm25' && hybridEnabled() ? hybrid : pending
  ctx.storeRoot = plur.storageRoot

  const context = formatEngramBody(result) || null
  const count = context ? result.count : 0
  // Team-server degradation lines print only on state change and at most once per 4h per host.
  const degradationLines = surfaceRemoteOutcomes(plur)
  const payloadSessionId = typeof input.session_id === 'string' ? input.session_id : ''
  const askSessionId = payloadSessionId || process.env.CLAUDE_SESSION_ID || ''

  const notices = await buildSessionNotices({
    plur, dir, policy, projectRemote, flags,
    sessionId: isRehydrate ? '' : payloadSessionId,
    trustAskSessionId: askSessionId,
    result,
    includeRefusal: true,
    includeSkippedStore: !isRehydrate,
    includeSemantic: !isRehydrate,
    includeRemoteOnly: true,
    remoteOnlySessionStart: !isRehydrate,
    includeCachedServer: !isRehydrate,
    includeUntrustedAsk: !isRehydrate,
    prompt: typeof input.prompt === 'string' ? input.prompt : '',
    legacyLines,
  })

  const parts: string[] = []
  if (isRehydrate) {
    parts.push(`[PLUR Memory — rehydrated after compaction, ${count} engrams]`)
  } else {
    parts.push(`[PLUR Memory — session started, ${count} engrams injected]`)
    parts.push(...notices.cachedServer, ...notices.legacy)
    if (injectSessionId) parts.push(`Session ID: ${injectSessionId}`)
    if (projectConfig.domain) parts.push(`Project domain: ${projectConfig.domain}`)
    if (projectConfig.scope && !plur.remoteOnlyFolder()) parts.push(`Project scope: ${projectConfig.scope} — use this scope for plur_learn calls`)
    parts.push(...await sessionStartPinLines(plur))
    if (notices.skippedStore) parts.push(notices.skippedStore)
    if (notices.semantic) parts.push(notices.semantic)
    if (notices.trustAsk) parts.push('', notices.trustAsk)

    const deferredNotice = processDeferredWrapups(plur, checkpointRoot(flags))
    if (deferredNotice) parts.push('', deferredNotice)
  }

  parts.push(...degradationLines, ...notices.remoteOnly)
  if (notices.refusal) parts.push(notices.refusal)
  if (context) parts.push('', context)
  const correction = isRehydrate ? null : promptCorrection(input)
  if (correction) parts.push('', correction)
  if (parts.length === 0) return

  const delivered = await emitConfirmed(hookEventName, parts.join('\n'), () => ctx.stopping)
  if (delivered && pendingMarker && marker) {
    writeStateFile(marker, pendingMarker)
    linkSession(checkpointRoot(flags), newSessionId, input.session_id)
  }
  if (delivered && resultHasPins(result)) {
    recordPinsDelivered(input.session_id, pinEpoch, overflowOf(result, plur.injectionBudget()))
  }
}

/** Advisory: a failure leaves the pin lines out, never breaking session start. */
export async function sessionStartPinLines(plur: Pick<Plur, 'pinFitReport' | 'pendingPinRequests'>): Promise<string[]> {
  const lines: string[] = []
  try {
    const overflow = formatPinOverflowLine(await plur.pinFitReport())
    if (overflow) lines.push(`[PLUR] ${overflow}`)
  } catch { /* advisory */ }
  try {
    const pending = formatPendingPinRequestsLine(await plur.pendingPinRequests())
    if (pending) lines.push(`[PLUR] ${pending}`)
  } catch { /* advisory */ }
  return lines
}
