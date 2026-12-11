import { memoryOffNotice, plurRoot, DEFAULT_INJECTION_BUDGET } from '@plur-ai/core'
import { type GlobalFlags } from '../plur.js'
import { agyHookFolder, folderAskOnce, createAskPlur } from '../lib/folder-gate.js'
import type { FolderPolicy } from '@plur-ai/core'
import {
  readStdinJson,
  runAgyHook,
  injectWithFallback,
  agyConversationId,
  agyMarkSessionStarted,
  agyCounterPath,
  agyIncrementCounter,
  agyTextHash,
  readAgyTurnCache,
  writeAgyTurnCache,
  lastUserInput,
  emitInjectSteps,
} from '../lib/agy-hook-io.js'
import { prepareHookPlur, buildSessionNotices, formatEngramBody } from '../lib/hook-recall.js'
import { recordInjected } from '../lib/auto-rate.js'

/**
 * plur hook-agy-pre-invocation — Antigravity `PreInvocation` hook; session batch, recall
 * and the learn nudge all ride here. The prompt is read from `transcriptPath` (unreadable
 * → generic batch). It fires before EVERY invocation and ephemerals last one, so the
 * turn's message is cached and replayed; turn identity is (step_index, text hash).
 * Input: camelCase JSON { conversationId, invocationNum, transcriptPath, workspacePaths, ... }
 * Output: {"injectSteps":[{"ephemeralMessage": "..."}]} or nothing.
 */

const TURNS_BETWEEN_NUDGES = 6

export async function run(_args: string[], flags: GlobalFlags): Promise<void> {
  await runAgyHook('agy pre-invocation', async () => {
    const input = readStdinJson()

    // Every workspace root decides, not only the first: off wins, remote-only fails closed.
    const decision = agyHookFolder(input.workspacePaths, flags)
    const policy: FolderPolicy | null = decision ? decision.policy : null
    if (policy?.mode === 'off') return
    const workspace = decision?.dir ?? null

    const conversationId = agyConversationId(input)
    if (!conversationId) return

    const transcriptPath = String(input.transcriptPath ?? '')
    const user = transcriptPath ? lastUserInput(transcriptPath) : null
    const userHash = user ? agyTextHash(user.text) : ''

    // readAgyTurnCache validates the embedded conversationId, so a sanitized-path
    // collision between two conversations is never replayed.
    const rawCached = readAgyTurnCache(conversationId)
    // Replayed only under the same folder decision: never when the map cannot be read,
    // or in a remote-only folder unless cached there for the same team scope.
    const unresolved = policy?.reason === 'malformed-map' || policy?.reason === 'resolver-error'
    const cached = rawCached && (unresolved || rawCached.mode !== policy?.mode ||
      (policy?.mode === 'remote-only' && rawCached.scope !== policy.scope)) ? null : rawCached

    const isFirst = cached === null && Number(input.invocationNum ?? 0) === 0 &&
      (user === null || user.firstInTranscript)
    const isNewTurn = user !== null &&
      (cached === null || user.stepIndex > cached.step || userHash !== cached.textHash ||
        (cached.offset !== undefined && user.offset !== cached.offset))
    if (!isFirst && !isNewTurn) {
      if (cached !== null && user === null && transcriptPath) {
        process.stderr.write('[plur] agy: transcript unreadable — replaying the last turn\'s memory rather than re-recalling.\n')
      }
      if (cached?.message) emitInjectSteps(cached.message)
      return
    }

    if (policy?.mode === 'ask') {
      // In an undecided (ask) folder emit only the question once per conversation, never memory.
      const about = decision?.askAbout ?? workspace
      if (!about) return
      // No store discovery: asking must not register this folder's .plur store.
      const ask = folderAskOnce({ dir: about, policy, sessionId: conversationId, flags, plur: () => createAskPlur(flags), prompt: user?.text ?? '' }) ?? ''
      writeAgyTurnCache({ conversationId, step: user?.stepIndex ?? 0, textHash: userHash, message: ask, mode: policy.mode })
      if (ask) emitInjectSteps(ask)
      return
    }

    agyMarkSessionStarted(conversationId)

    const off = memoryOffNotice(plurRoot(flags.path), conversationId)
    if (off !== null) {
      writeAgyTurnCache({
        conversationId,
        step: user?.stepIndex ?? 0,
        textHash: userHash,
        message: off,
        ...(user ? { offset: user.offset } : {}),
        ...(policy ? { mode: policy.mode, ...(policy.scope ? { scope: policy.scope } : {}) } : {}),
      })
      if (off) emitInjectSteps(off)
      return
    }

    // Resolve project settings from the workspace path, never process.cwd()
    // (which is Antigravity's hooks.json directory).
    const { plur, projectRemote, projectConfig } = prepareHookPlur(flags, workspace, policy)
    const injectOpts = {
      budget: plur.injectionBudget?.() ?? DEFAULT_INJECTION_BUDGET,
      include_pinned: true,
      ...(projectConfig.scope ? { scope: projectConfig.scope } : {}),
      ...(projectRemote.remoteProject ? { remote_project: projectRemote.remoteProject } : {}),
    }
    const task = user?.text ?? 'general session start'

    let message: string
    try {
      const { result, mode } = await injectWithFallback(plur, task, injectOpts)
      recordInjected('agy', conversationId, result.injected_ids)
      const body = formatEngramBody(result)
      const notices = await buildSessionNotices({
        plur,
        dir: workspace,
        policy,
        projectRemote,
        flags,
        sessionId: conversationId,
        result,
        includeRefusal: isFirst,
        includeSkippedStore: !!workspace,
        includeSemantic: true,
        includeRemoteOnly: isFirst,
        remoteOnlySessionStart: true,
        includeUntrustedAsk: !!(workspace && policy),
        prompt: user?.text ?? '',
      })
      const header = isFirst
        ? [
          `[PLUR Memory — session started, ${result.count} engrams injected via ${mode}]` +
            (projectConfig.scope && !plur.remoteOnlyFolder() ? `\nProject scope: ${projectConfig.scope} — use this scope for plur_learn calls` : ''),
          ...notices.remoteOnly,
        ].join('\n')
        : `[PLUR Memory — ${result.count} engrams recalled for this prompt via ${mode}]`
      const refusal = notices.refusal ? `${notices.refusal}\n\n` : ''
      message = refusal + (body ? `${header}\n\n${body}` : (isFirst ? header : ''))
      const hint = [notices.skippedStore, notices.semantic].filter(Boolean).join('\n')
      if (hint) message = message ? `${hint}\n${message}` : hint
      if (notices.trustAsk) message = message ? `${message}\n\n${notices.trustAsk}` : notices.trustAsk
    } catch (err: unknown) {
      process.stderr.write(`[plur] agy injection failed: ${(err as Error)?.message ?? 'unknown error'}\n`)
      message = isFirst
        ? '[PLUR Memory — injection FAILED at session start] Recalled memory is unavailable; run `plur doctor` in a terminal.'
        : ''
    }

    const turns = agyIncrementCounter(agyCounterPath(conversationId, 'turncount'))
    if (turns % TURNS_BETWEEN_NUDGES === 0) {
      message += (message ? '\n\n' : '') +
        '[PLUR Memory] If anything this session is worth remembering — a correction, a ' +
        'preference, a convention — call plur_learn now with an explicit domain and scope. ' +
        'Call plur_session_end before you finish.'
    }

    writeAgyTurnCache({
      conversationId,
      step: user?.stepIndex ?? 0,
      textHash: userHash,
      message,
      ...(user ? { offset: user.offset } : {}),
      ...(policy ? { mode: policy.mode, ...(policy.scope ? { scope: policy.scope } : {}) } : {}),
    })

    if (!message) return
    emitInjectSteps(message)
  })
}
