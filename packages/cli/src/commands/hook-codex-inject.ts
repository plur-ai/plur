import { memoryOffNotice, plurRoot, DEFAULT_INJECTION_BUDGET } from '@plur-ai/core'
import { type GlobalFlags } from '../plur.js'
import { hookFolderPolicy, payloadDir, folderAskOnce, createAskPlur } from '../lib/folder-gate.js'
import { readStdinJson, codexSessionId, markSessionStarted, isSessionStarted } from '../lib/codex-hook-io.js'
import { runFailOpenHook, emitHookSpecificOutput, emitConfirmed, injectWithFallback } from '../lib/hook-runtime.js'
import { prepareHookPlur, buildSessionNotices, formatEngramBody } from '../lib/hook-recall.js'
import { codexPinContextId, overflowOf, pinsDue, readPinMarker, recordPinsDelivered, resultHasPins } from '../lib/pin-marker.js'
import { hookHost } from '../lib/hook-host.js'
import { recordInjected } from '../lib/auto-rate.js'

/**
 * plur hook-codex-inject — Codex `UserPromptSubmit` hook: recalls engrams for THIS prompt
 * and returns them as `additionalContext`. Synchronous (async context would land on the
 * next turn), hybrid-first with a BM25 fallback — see `injectWithFallback`.
 * Also marks the session sentinel, since resumed/forked sessions may skip SessionStart.
 * Input: JSON on stdin { session_id, turn_id, cwd, hook_event_name, prompt, ... }.
 * Output: { hookSpecificOutput: { hookEventName, additionalContext } } or nothing.
 */
export async function run(_args: string[], flags: GlobalFlags, payload?: Record<string, unknown>): Promise<void> {
  await runFailOpenHook('codex inject', async () => {
    const input = payload ?? readStdinJson()
    const sessionId = codexSessionId(input)
    const prompt = String(input.prompt ?? '').trim()

    // Off is silent; ask prints the one question on the first prompt
    // of the session (no memories, no sentinel), then nothing.
    const dir = payloadDir(input)
    const policy = hookFolderPolicy(dir, flags)
    if (policy.mode === 'off') return
    if (policy.mode === 'ask') {
      // No store discovery: asking must not register this folder's .plur store.
      const ask = folderAskOnce({ dir, policy, sessionId, flags, plur: () => createAskPlur(flags), prompt })
      if (ask) emitHookSpecificOutput('UserPromptSubmit', ask)
      return
    }

    const firstForSession = !(sessionId && isSessionStarted(sessionId))
    if (sessionId) markSessionStarted(sessionId)

    const off = memoryOffNotice(plurRoot(flags.path), sessionId ?? '')
    if (off !== null) {
      if (off) emitHookSpecificOutput('UserPromptSubmit', off)
      return
    }

    if (!prompt) return

    try {
      const { plur, projectRemote, projectConfig } = prepareHookPlur(flags, dir, policy)
      const { scope } = projectConfig
      const pinCtx = sessionId ? codexPinContextId(sessionId) : null
      const pinMarker = pinCtx ? readPinMarker(pinCtx) : null
      const budget = plur.injectionBudget?.() ?? DEFAULT_INJECTION_BUDGET
      const includePinned = pinsDue(pinMarker, budget)
      const pinEpoch = pinMarker?.epoch ?? 0
      const injectOpts = {
        budget,
        include_pinned: includePinned,
        trigger: 'hook:prompt' as const, // #1973
        ...(scope ? { scope } : {}),
        ...(projectRemote.remoteProject ? { remote_project: projectRemote.remoteProject } : {}),
      }

      const { result, mode } = await injectWithFallback(plur, prompt, injectOpts)
      const host = hookHost()
      // Copilot's end-of-turn hook does not carry the reply, so nothing would rate them.
      if (host !== 'copilot') recordInjected(host, sessionId, result.injected_ids)

      const body = formatEngramBody(result)
      const built = await buildSessionNotices({
        plur,
        dir,
        policy,
        projectRemote,
        flags,
        sessionId: sessionId ?? '',
        result,
        includeRefusal: firstForSession,
        includeSkippedStore: !!sessionId,
        includeSemantic: true,
        includeRemoteOnly: true,
        remoteOnlySessionStart: firstForSession,
        includeUntrustedAsk: true,
        prompt,
      })
      const notices = [
        built.refusal,
        built.skippedStore,
        built.semantic,
        ...built.remoteOnly,
        built.trustAsk,
      ].filter((n): n is string => n !== null)

      if (result.count === 0 || !body) {
        if (notices.length > 0) emitHookSpecificOutput('UserPromptSubmit', notices.join('\n'))
        return
      }

      const notice = notices.length > 0 ? `${notices.join('\n')}\n\n` : ''
      const delivered = await emitConfirmed(
        'UserPromptSubmit',
        `${notice}[PLUR Memory — ${result.count} engrams recalled for this prompt via ${mode}]\n\n${body}`,
      )
      if (delivered && includePinned && pinCtx && resultHasPins(result)) {
        recordPinsDelivered(pinCtx, pinEpoch, overflowOf(result, budget))
      }
    } catch (err: unknown) {
      process.stderr.write(`[plur] codex inject failed: ${(err as Error)?.message ?? 'unknown error'}\n`)
    }
  })
}
