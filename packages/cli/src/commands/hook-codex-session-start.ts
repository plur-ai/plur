import { memoryOffNotice, plurRoot, DEFAULT_INJECTION_BUDGET } from '@plur-ai/core'
import { type GlobalFlags } from '../plur.js'
import { bumpPinEpoch, codexPinContextId } from '../lib/pin-marker.js'
import { hookFolderPolicy, payloadDir, clearFolderAsk, isResumeStart } from '../lib/folder-gate.js'
import { readStdinJson, codexSessionId, markSessionStarted } from '../lib/codex-hook-io.js'
import { runFailOpenHook, emitHookSpecificOutput, injectWithFallback } from '../lib/hook-runtime.js'
import { prepareHookPlur, buildSessionNotices, formatEngramBody } from '../lib/hook-recall.js'
import { recordInjected } from '../lib/auto-rate.js'
import { hookHost } from '../lib/hook-host.js'
import { recordHookRun } from '../lib/hook-runs.js'

/**
 * plur hook-codex-session-start — Codex `SessionStart` hook (startup, resume,
 * clear, compact; see `source`). Advisory: marks the sentinel and delivers an
 * opening batch via `hookSpecificOutput.additionalContext`.
 * Synchronous, hybrid-first with a BM25 fallback on a soft deadline
 * (`injectWithFallback`). It must not be async: Codex delivers async hook
 * context late (in `codex exec`, never).
 * Input: stdin JSON { session_id, cwd, hook_event_name, model, permission_mode, source }.
 */
export async function run(_args: string[], flags: GlobalFlags): Promise<void> {
  await runFailOpenHook('codex session-start', async () => {
    const input = readStdinJson()
    // A resumed session keeps its id, but SessionEnd deleted its nonces. Forget that it was asked,
    // so its first prompt asks again with a fresh nonce. Only on resume: startup, clear and compact keep it.
    if (isResumeStart(input)) clearFolderAsk(String(input.session_id ?? input.conversation_id ?? ''))
    const dir = payloadDir(input)
    const policy = hookFolderPolicy(dir, flags)
    if (policy.mode !== 'off' && policy.reason !== 'malformed-map' && policy.reason !== 'resolver-error' && input.source !== 'compact') {
      recordHookRun(hookHost(), flags.path)
    }
    if (policy.mode !== 'on' && policy.mode !== 'remote-only') return
    const sessionId = codexSessionId(input)
    if (!sessionId) return

    markSessionStarted(sessionId)
    bumpPinEpoch(codexPinContextId(sessionId), { notesRoot: flags.path })

    const off = memoryOffNotice(plurRoot(flags.path), sessionId)
    if (off !== null) {
      if (off) emitHookSpecificOutput('SessionStart', off)
      return
    }

    let context: string
    try {
      const isCompact = input.source === 'compact'
      const { plur, projectRemote, projectConfig, legacyLines } = prepareHookPlur(flags, dir, policy, {
        cleanupLegacy: !isCompact,
      })
      const injectOpts = {
        budget: plur.injectionBudget?.() ?? DEFAULT_INJECTION_BUDGET,
        include_pinned: false,
        trigger: 'hook:session-start' as const, // #1973
        ...(projectConfig.scope ? { scope: projectConfig.scope } : {}),
        ...(projectRemote.remoteProject ? { remote_project: projectRemote.remoteProject } : {}),
      }

      const { result, mode } = await injectWithFallback(plur, 'general session start', injectOpts)
      const host = hookHost()
      if (host !== 'copilot') recordInjected(host, sessionId, result.injected_ids)
      const body = formatEngramBody(result)

      const header = `[PLUR Memory — session started, ${result.count} engrams injected via ${mode}]` +
        (projectConfig.scope && !plur.remoteOnlyFolder() ? `\nProject scope: ${projectConfig.scope} — use this scope for plur_learn calls` : '')

      // Never silent: report refused/withheld remote settings, cached server status,
      // legacy cleanup, and remote-only lines through the shared notice builder.
      const notices = await buildSessionNotices({
        plur,
        dir,
        policy,
        projectRemote,
        flags,
        sessionId,
        result,
        includeRefusal: true,
        includeRemoteOnly: true,
        remoteOnlySessionStart: true,
        includeCachedServer: !isCompact,
        legacyLines,
      })
      const refusal = notices.refusal ? `${notices.refusal}\n\n` : ''
      const fullHeader = [header, ...notices.cachedServer, ...notices.legacy, ...notices.remoteOnly].join('\n')
      context = refusal + (body ? `${fullHeader}\n\n${body}` : fullHeader)
    } catch (err: unknown) {
      context = '[PLUR Memory — injection FAILED at session start] ' +
        `(${(err as Error)?.message ?? 'unknown error'}). Recalled memory is unavailable; run ` +
        '`plur doctor` in a TERMINAL (the CLI command — it checks the wiring of this tool; ' +
        'the plur_doctor MCP tool only checks the embedder/remote store, not this).'
    }

    emitHookSpecificOutput('SessionStart', context)
  })
}
