import { plurRoot, suppressionProblem, DEFAULT_INJECTION_BUDGET } from '@plur-ai/core'
import { type GlobalFlags } from '../plur.js'
import { existsSync, readFileSync, unlinkSync } from 'fs'
import { cursorHookFolder, folderAskOnce, isFolderAskText, createAskPlur } from '../lib/folder-gate.js'
import { cursorContextRulePath } from '../mcp-config.js'
import { readStdinJson, cursorConversationId, markSessionStarted, writeContextRule, writeQuestionRule, removeGeneratedContextRules } from '../lib/cursor-hook-io.js'
import { prepareHookPlur, buildSessionNotices, formatEngramBody } from '../lib/hook-recall.js'
import { recordInjected } from '../lib/auto-rate.js'
import { recordHookRun } from '../lib/hook-runs.js'

/**
 * plur hook-cursor-session-start — Cursor `sessionStart` hook (fire-and-forget
 * on Cursor's side, so it gates nothing). Writes the sentinel hook-cursor-guard
 * checks, and recalled engrams into `.cursor/rules/plur-context.mdc` via
 * `writeContextRule()` (primary: Cursor can drop `additional_context` in a
 * race); also emits `{ additional_context }` on stdout.
 * BM25-only, deliberately: the hook must BE fast and hybrid's cold embedder load
 * is far too slow. Do not change this to try hybrid first. Not fired for
 * background/cloud agents; hook-cursor-post-tool covers those.
 */

export async function run(_args: string[], flags: GlobalFlags): Promise<void> {
  const input = readStdinJson()

  const { dir, policy, askAbout, cleanupDirs } = cursorHookFolder(input, flags)
  if (policy.mode === 'off') {
    for (const root of cleanupDirs ?? (dir ? [dir] : [])) removeGeneratedContextRules(root)
    return
  }
  recordHookRun('cursor', flags.path)
  if (dir && policy.mode === 'ask') removeStaleAsk(cursorContextRulePath(dir))
  if (policy.mode === 'remote-only' || (policy.mode === 'ask' && cleanupDirs)) {
    for (const root of new Set([...(cleanupDirs ?? []), ...(dir ? [dir] : [])])) removeGeneratedContextRules(root)
  }

  const conversationId = cursorConversationId(input)
  if (!conversationId) return

  if (policy.mode === 'ask') {
    // Never create a missing workspace root: ask about `askAbout`, show from `dir` if it exists.
    const about = askAbout ?? dir
    if (!about) return
    // No store discovery: asking must not register this folder's .plur store.
    const ask = folderAskOnce({ dir: about, policy, sessionId: conversationId, flags, plur: () => createAskPlur(flags) })
    if (!ask) return
    if (dir) writeQuestionRule(ask, dir)
    process.stdout.write(JSON.stringify({ additional_context: ask }))
    return
  }
  if (!dir) return
  const rulePath = cursorContextRulePath(dir)

  markSessionStarted(conversationId)

  let fullContext: string
  try {
    const { plur, projectRemote, projectConfig, legacyLines } = prepareHookPlur(flags, dir, policy, {
      cleanupLegacy: true,
    })
    const injectOpts = {
      budget: plur.injectionBudget?.() ?? DEFAULT_INJECTION_BUDGET,
      include_pinned: true,
      trigger: 'hook:session-start' as const, // #1973
      ...(projectConfig.scope ? { scope: projectConfig.scope } : {}),
    }

    // BM25-only by design (10s hook budget; hybrid cold embedder load exceeds it).
    const result = await plur.inject('general session start', injectOpts)
    recordInjected('cursor', conversationId, result.injected_ids)
    const count = result.count
    const context = formatEngramBody(result)

    const notices = await buildSessionNotices({
      plur,
      dir,
      policy,
      projectRemote,
      flags,
      sessionId: conversationId,
      result,
      includeRefusal: true,
      includeSkippedStore: true,
      includeSemantic: true,
      includeRemoteOnly: true,
      remoteOnlySessionStart: true,
      includeCachedServer: true,
      includeUntrustedAsk: true,
      legacyLines,
    })
    const hint = [notices.skippedStore, notices.semantic].filter(Boolean).join('\n')
    const header = [
      `[PLUR Memory — session started, ${count} engrams injected]` +
        (projectConfig.scope && !plur.remoteOnlyFolder() ? `\nProject scope: ${projectConfig.scope} — use this scope for plur_learn calls` : '') +
        (hint ? `\n${hint}` : ''),
      ...notices.remoteOnly,
      ...notices.cachedServer,
      ...notices.legacy,
    ].join('\n')

    const refusal = notices.refusal ? `${notices.refusal}\n\n` : ''
    const withAsk = notices.trustAsk ? `${header}\n\n${notices.trustAsk}` : header
    fullContext = refusal + (context ? `${withAsk}\n\n${context}` : withAsk)
  } catch (err: unknown) {
    const off = suppressionProblem(plurRoot(flags.path))
    fullContext = off ? `[PLUR] ${off} Tell the user; the repair is theirs to choose.` : '[PLUR Memory — injection FAILED this session start] ' +
      `(${(err as Error)?.message ?? 'unknown error'}). Recalled memory is unavailable; run ` +
      '`plur doctor` in a TERMINAL (the CLI command — checks .cursor/ wiring; ' +
      'the plur_doctor MCP tool only checks the embedder/remote-store, not this) to diagnose.'
  }

  // Primary channel — always write, even at count 0 or on failure, so the
  // rule file reflects THIS session's real state rather than going stale.
  writeContextRule(fullContext, rulePath)
  process.stdout.write(JSON.stringify({ additional_context: fullContext }))
}

/**
 * A question an earlier session left in the rule file must not outlive the
 * decision: removed when the folder is not `on`. Only our own question is touched.
 */
function removeStaleAsk(rulePath: string): void {
  try {
    if (existsSync(rulePath) && isFolderAskText(readFileSync(rulePath, 'utf8'))) unlinkSync(rulePath)
  } catch { /* best-effort */ }
}
