import { memoryOffNotice, plurRoot, DEFAULT_INJECTION_BUDGET } from '@plur-ai/core'
import { createPlur, type GlobalFlags } from '../plur.js'
import { bumpPinEpoch, codexPinContextId } from '../lib/pin-marker.js'
import { hookFolderPolicy, payloadDir, sessionSettings, clearFolderAsk, isResumeStart, bindHookFolder, remoteOnlyLines } from '../lib/folder-gate.js'
import { readStdinJson, runCodexHook, codexSessionId, markSessionStarted, emitContext, injectWithFallback } from '../lib/codex-hook-io.js'
import { resolveProjectRemote, projectRemoteRefusalNotice, projectRemoteWithheldNotice } from '../lib/project-remote.js'
import { recordInjected } from '../lib/auto-rate.js'
import { recordHookRun } from '../lib/hook-runs.js'
import { cachedServerLines } from '../lib/server-session.js'
import { cleanupLegacyProjectAtSessionStart } from '../lib/legacy-plur-yaml.js'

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
  await runCodexHook('codex session-start', async () => {
    const input = readStdinJson()
    // A resumed session keeps its id, but SessionEnd deleted its nonces. Forget that it was asked, so its first prompt asks again
    // with a fresh nonce. Only on resume: startup, clear and compact keep it.
    if (isResumeStart(input)) clearFolderAsk(String(input.session_id ?? input.conversation_id ?? '')) // the key hook-codex-inject asks under
    // Only an `on` folder gets a session batch. An `ask` folder is
    // asked by hook-codex-inject on the first prompt; `off` is silent.
    const dir = payloadDir(input)
    const policy = hookFolderPolicy(dir, flags)
    if (policy.mode !== 'off' && policy.reason !== 'malformed-map' && policy.reason !== 'resolver-error' && input.source !== 'compact') recordHookRun('codex', flags.path)
    if (policy.mode !== 'on' && policy.mode !== 'remote-only') return
    const sessionId = codexSessionId(input)
    if (!sessionId) return

    markSessionStarted(sessionId)
    // #2001: every SessionStart (startup, resume, clear, compact) opens a
    // context whose earlier injections may be gone: a new pin epoch, so the
    // next prompt carries the pins again. Only past the folder gate: an off,
    // undecided or unreadable folder writes no session state at all.
    bumpPinEpoch(codexPinContextId(sessionId), { notesRoot: flags.path })

    const off = memoryOffNotice(plurRoot(flags.path), sessionId)
    if (off !== null) {
      if (off) emitContext('SessionStart', off)
      return
    }

    // Wrapped like the Cursor equivalent: if inject() throws AFTER the
    // sentinel is written, the guard has already stopped enforcing, so
    // silence here would be indistinguishable from "0 engrams matched".
    // Say so explicitly instead.
    let context: string
    try {
      const plur = createPlur(flags)
      bindHookFolder(plur, dir, policy)
      const legacyLines = input.source === 'compact' ? [] : cleanupLegacyProjectAtSessionStart(dir, plur.storageRoot)
      // Carry the project's remote settings so Enterprise team memory reaches
      // Codex at session start. The helper applies the folder trust gate, so an
      // untrusted project cannot redirect memory to its own server.
      const projectRemote = resolveProjectRemote(plur, dir)
      const projectConfig = sessionSettings(policy, projectRemote.config)
      // #2001: the pins are delivered once per context by the prompt hook
      // (hook-codex-inject), right after this new epoch; the session batch
      // leaves them out so the context does not hold two copies.
      const injectOpts = {
        // config.yaml `injection_budget`, the same budget as every harness (#2001).
        budget: plur.injectionBudget?.() ?? DEFAULT_INJECTION_BUDGET,
        include_pinned: false,
        trigger: 'hook:session-start' as const, // #1973
        ...(projectConfig.scope ? { scope: projectConfig.scope } : {}),
        ...(projectRemote.remoteProject ? { remote_project: projectRemote.remoteProject } : {}),
      }

      const { result, mode } = await injectWithFallback(plur, 'general session start', injectOpts)
      recordInjected('codex', sessionId, result.injected_ids) // for auto-rating
      const body = result.count > 0
        ? [result.directives, result.constraints, result.consider].filter(Boolean).join('\n')
        : ''

      const header = `[PLUR Memory — session started, ${result.count} engrams injected via ${mode}]` +
        (projectConfig.scope && !plur.remoteOnlyFolder() ? `\nProject scope: ${projectConfig.scope} — use this scope for plur_learn calls` : '')

      // Never silent: if the project declared remote settings we
      // refused, say so here — this is the only model-visible surface.
      const refusal = projectRemote.refusedFrom
        ? `${projectRemoteRefusalNotice(projectRemote.refusedFrom, plur.storageRoot)}\n\n`
        : projectRemote.withheldUrl ? `${projectRemoteWithheldNotice(projectRemote.withheldUrl)}\n\n` : ''
      // remote-only: where memory goes, and that the team server did not answer.
      const serverLines = input.source === 'compact' ? [] : await cachedServerLines(plur, dir, policy)
      const fullHeader = [header, ...serverLines, ...legacyLines, ...remoteOnlyLines(plur, result, true)].join('\n')
      context = refusal + (body ? `${fullHeader}\n\n${body}` : fullHeader)
    } catch (err: unknown) {
      context = '[PLUR Memory — injection FAILED at session start] ' +
        `(${(err as Error)?.message ?? 'unknown error'}). Recalled memory is unavailable; run ` +
        '`plur doctor` in a TERMINAL (the CLI command — it checks ~/.codex wiring and hook trust; ' +
        'the plur_doctor MCP tool only checks the embedder/remote store, not this).'
    }

    emitContext('SessionStart', context)
  })
}
