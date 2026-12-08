import { randomUUID } from 'crypto'
import {
  describeOutboxForSession, enterpriseRecoveryHint, getCachedUpdateCheck, isSharedScope,
  minorVersionsBehind, normalizeEndpointUrl, PLUR_PACKAGE, remoteOnlySessionLine,
  remoteOnlyUnservedNotice, resolveRecallDeadlineMs, semanticSearchNotice, UPDATE_COMMAND,
  WARM_REMOTE_RECALL_TIMEOUT_MS,
  type OutboxSummary, type RecallRemoteReport, type RemoteOnlyStatus,
} from '@plur-ai/core'
import { fitSessionStartResponse, sessionStartPage, collapseFlushWarnings } from '../session-start-budget.js'
import { startBackgroundDiscovery, discoverySummary, discoveryWarnings, serverEndpointKeys, isDiscoveryEnabled } from '../background-discovery.js'
import { VERSION } from '../version.js'
import type { ToolDefinition } from './types.js'
import {
  activeToolProfile, mcpCanary, readTrustedProjectConfig, _cleanExpiredSessions,
  _folderContext, _implicitSessionId, _recordInjectionTelemetry, _sessionTelemetry,
} from './session-state.js'
import {
  attachRemoteStoreDegradation, extensionFields, flushOutboxWithReport,
  formatSessionInjectBlock, redactStoreErrors,
} from './shared-helpers.js'

const PLUR_GUIDE_EMPTY = `## PLUR — Empty Store

You have **0 engrams**. This session's learnings will be lost unless you store them.

### What to store (call plur_learn):
- When the user corrects you ("no, use X not Y")
- When the user states a preference ("always do X", "never Y")
- When you discover a convention or pattern in the codebase
- Architecture decisions and their rationale

### Session workflow:
1. Work on your task
2. Call **plur_learn** whenever you encounter something worth remembering
3. Call **plur_session_end** before the conversation ends — suggest new engrams

The more you store now, the smarter you start next session.`

/** How many remote scopes the session-start guide names before "+N more". */
export const GUIDE_SCOPE_LIST_MAX = 20

const PLUR_GUIDE = `## PLUR Quick Start

### Session Workflow
1. **plur_session_start** (you just called this) — context loaded
2. Work on your task
3. Call **plur_learn** when the user corrects you or states a preference
4. Call **plur_feedback** to rate which injected engrams helped
5. Call **plur_session_end** before the conversation ends — suggest new engrams

### Core Tools
- **plur_learn** — one assertion per call, small enough to act on at a glance. The
  mechanism goes in \`rationale\`, the evidence in \`source\`. Call it often, and do not
  force one: a bad engram costs injection budget forever, a missed one costs a re-ask.
  For anything beyond a one-line correction, use the \`plur-create-engrams\` skill —
  it is the authoring contract, not a style preference.
- **plur_recall** — search engrams by topic (default: hybrid BM25 + embeddings; use mode:"keyword" for BM25-only)
- **plur_forget** — retire an outdated engram`

export function sessionStartTool(): ToolDefinition {
  return {
    name: 'plur_session_start',
    description: 'Start a session — inject relevant engrams for your task. Call at the beginning of every session.',
    annotations: { title: 'Session Start', readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'What you are working on (triggers engram injection)' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tags to filter injected engrams' },
        default_scope: { type: 'string', description: 'Default scope for plur_learn calls this session when no explicit scope is provided. Only set this if you want ALL engrams to route to a specific store. Usually, leave unset and pass scope per-engram based on relevance.' },
        session_id: { type: 'string', description: 'With page: the session whose further memory pages to return (from the first plur_session_start response).' },
        page: { type: 'number', description: 'A later page (2, 3, …) of a session start whose memory did not fit one response (memory.status "paged"); pass it with session_id. Starts no new session.' },
      },
      required: ['task'],
    },
    handler: async (args, plur) => {
      if (args.page !== undefined) return sessionStartPage(String(args.session_id ?? ''), Number(args.page))
      const deadline_at = Date.now() + resolveRecallDeadlineMs()
      mcpCanary.reset()
      mcpCanary.signal('session_start_hook')
      startBackgroundDiscovery(plur)
      const session_id = randomUUID()
      const task = args.task as string
      const tags = args.tags as string[] | undefined

      _cleanExpiredSessions(plur)
      plur.openSession = _implicitSessionId
      _sessionTelemetry.set(session_id, {
        pack_counts: {},
        injection_calls: 0,
        started_at: new Date().toISOString(),
      })

      const outboxFlush = await flushOutboxWithReport(plur, collapseFlushWarnings)
      const outbox_result = outboxFlush.result

      // Best-effort: never fails session start.
      let outbox_needs: OutboxSummary | undefined
      let outbox_summary: OutboxSummary | undefined
      try {
        outbox_summary = await plur.outboxSummary()
        if (outbox_summary.needs_action > 0) outbox_needs = outbox_summary
      } catch { /* reported via outbox_error when the store itself is the problem */ }

      const remote_scopes = plur.getWritableRemoteScopes().map(s => {
        const md = plur.getScopeMetadata(s.scope)
        return {
          ...s,
          ...(md?.description ? { description: md.description } : {}),
          ...(md?.covers && md.covers.length > 0 ? { covers: md.covers } : {}),
        }
      })

      const projectConfig = readTrustedProjectConfig(plur)
      const explicit_default_scope = (args.default_scope as string | undefined) ?? null
      // Through the server the workspace resolver always decides the session scope; never fall back to the server folder's .plur.yaml.
      const folderCtx = _folderContext(args)
      let workspace: { scope: string | null; key: string } | null = null
      if (folderCtx) { try { workspace = await folderCtx.resolve() } catch { workspace = null } }
      const folder_scope = folderCtx ? (workspace?.scope ?? null) : null
      const default_scope = explicit_default_scope ?? (folderCtx ? folder_scope : (projectConfig.scope ?? null)) ?? null
      const scope_source = explicit_default_scope
        ? 'caller'
        : folder_scope && folder_scope !== projectConfig.scope
          ? 'folder-map'
          : default_scope
            ? 'project-config'
            : 'none'
      const default_domain = projectConfig.domain ?? null

      if (!folderCtx) plur.setSessionScope(default_scope)
      plur.setSessionScope(default_scope, { session: session_id })
      const telemetryRec = _sessionTelemetry.get(session_id)
      if (telemetryRec) {
        telemetryRec.default_scope = default_scope
        telemetryRec.default_scope_source = scope_source as 'caller' | 'folder-map' | 'project-config' | 'none'
        if (workspace) { telemetryRec.workspace_key = workspace.key; telemetryRec.workspace_scope = workspace.scope }
      }

      const status = await plur.status().catch(() => null)
      const store_stats = {
        engram_count: status?.local_engram_count ?? 0,
        episode_count: status?.episode_count ?? 0,
        pack_count: status?.pack_count ?? 0,
      }
      const store_errors = status?.store_errors ? redactStoreErrors(status.store_errors) : undefined

      await plur.warmRemoteCaches().catch(() => {})

      let engrams: { text: string; count: number; injected_ids: string[] } | null = null
      let fromExtensions: Record<string, unknown> = {}
      let remoteOnlyStatus: RemoteOnlyStatus | undefined
      let injectionReport: { remote?: RecallRemoteReport; results_complete?: boolean; degraded_reason?: string; embedder_error?: string } = {}
      const injectScope = tags?.length ? `tags:${tags.join(',')}` : undefined
      try {
        const result = await plur.injectHybrid(task, {
          scope: injectScope,
          budget: plur.injectionBudget(),
          session_id,
          source: 'session_start',
          remote_timeout_ms: WARM_REMOTE_RECALL_TIMEOUT_MS,
          deadline_at,
        })
        remoteOnlyStatus = result.remote_only
        fromExtensions = { ...extensionFields(result), ...(result.count === 0 && result.warnings ? { injection_warnings: result.warnings } : {}) }
        injectionReport = {
          remote: result.remote,
          results_complete: result.results_complete,
          ...(result.degraded_reason ? { degraded_reason: result.degraded_reason } : {}),
          ...((result.mode === 'hybrid-degraded' || result.degraded_reason) && result.embedder_error ? { embedder_error: result.embedder_error } : {}),
        }
        _recordInjectionTelemetry(session_id, result.injected_packs)
        engrams = formatSessionInjectBlock(result)
      } catch {
        const result = await plur.inject(task, {
          scope: injectScope,
          budget: plur.injectionBudget(),
          session_id,
          source: 'session_start',
        })
        remoteOnlyStatus = result.remote_only
        fromExtensions = { ...extensionFields(result), ...(result.count === 0 && result.warnings ? { injection_warnings: result.warnings } : {}) }
        _recordInjectionTelemetry(session_id, result.injected_packs)
        engrams = formatSessionInjectBlock(result)
      }

      let guide: string
      if (engrams) {
        guide = `Session started with ${engrams.count} engrams from ${store_stats.engram_count} total. Remember to call plur_learn when corrected and plur_session_end before the conversation ends.`
      } else if (store_stats.engram_count === 0) {
        guide = PLUR_GUIDE_EMPTY
      } else {
        guide = `${PLUR_GUIDE}\n\nYou have ${store_stats.engram_count} engrams but none matched this task. Call plur_learn to capture new learnings from this session.`
      }

      const isFreshInstall = store_stats.engram_count === 0 && store_stats.episode_count === 0

      const versionCheck = getCachedUpdateCheck(PLUR_PACKAGE)
      let version_warning: string | undefined
      if (versionCheck?.updateAvailable && versionCheck.latest) {
        const behind = minorVersionsBehind(versionCheck.current, versionCheck.latest)
        if (behind > 2) {
          version_warning = `CRITICAL: Running PLUR v${versionCheck.current} — latest is v${versionCheck.latest} (${behind} minor versions behind). Known bugs may be present. Update immediately: ${UPDATE_COMMAND} (install the latest version globally; tool configs record the exact version)`
          guide = `⚠️ ${version_warning}\n\n${guide}`
        } else {
          version_warning = `Update available: PLUR v${versionCheck.current} → v${versionCheck.latest}. Run: ${UPDATE_COMMAND} (tool configs record the exact version)`
        }
      }

      if (projectConfig.warning) guide = `⚠️ ${projectConfig.warning}\n\n${guide}`

      const remoteOnly = plur.remoteOnlyFolder()
      const remoteOnlyNotice = remoteOnlyStatus && !remoteOnlyStatus.served ? remoteOnlyUnservedNotice(remoteOnlyStatus) : undefined
      if (remoteOnlyNotice) guide = `⚠️ ${remoteOnlyNotice}\n\n${guide}`

      if (remoteOnly) {
        guide += `\n\n${remoteOnlySessionLine(remoteOnly)}`
      } else if (scope_source === 'folder-map') {
        guide += `\n\nThis folder's scope: "${default_scope}" (from your folder map, plur folders). ` +
          `plur_learn calls without an explicit scope will be tagged with this scope. Pass scope: "global" only ` +
          `for genuinely cross-project knowledge.`
      } else if (scope_source === 'project-config') {
        guide += `\n\nAuto-detected project scope: "${default_scope}" (from .plur.yaml in the current project). ` +
          `plur_learn calls without an explicit scope will be tagged with this scope, keeping this project's ` +
          `knowledge separate from your other projects. Pass scope: "global" only for genuinely cross-project ` +
          `knowledge (general coding conventions, language gotchas, tool quirks).`
      } else if (scope_source === 'none') {
        guide += `\n\n⚠️ No project scope detected. plur_learn calls without explicit scope may AUTO-ROUTE to a ` +
          `registered team scope whose covers confidently match the engram's domain/tags (the response reports ` +
          `\`routed\` when that happens); otherwise they land at the unscoped default "global" and will appear in ` +
          `EVERY project's future sessions. Create a .plur.yaml NOW to prevent this: ` +
          `scope: "project:<your-project-name>". (This is every project's PERSONAL recall context, NOT team ` +
          `shared stores — use an explicit shared scope like project:/group: to reach a team store.) ` +
          `Note: an explicit scope=global RECALL surfaces all your personal engrams, but scope=global INJECT is ` +
          `targeted to the global namespace only — don't be surprised if a local engram a global recall finds is ` +
          `absent from a global inject.`
      }

      if (remote_scopes.length > 0) {
        const safe = (x: unknown) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
        const scopeList = remote_scopes.slice(0, GUIDE_SCOPE_LIST_MAX).map(s => {
          const detail = [
            s.description ? `— ${safe(s.description)}` : '',
            s.covers && s.covers.length > 0 ? `(covers: ${s.covers.map(safe).join(', ')})` : '',
          ].filter(Boolean).join(' ')
          return detail ? `"${safe(s.scope)}" ${detail}` : `"${safe(s.scope)}"`
        }).join('; ') + (remote_scopes.length > GUIDE_SCOPE_LIST_MAX ? `; +${remote_scopes.length - GUIDE_SCOPE_LIST_MAX} more` : '')
        if (!remoteOnly) guide += default_scope
          ? `\n\nSession default scope is set to "${default_scope}". To route an engram to a remote ` +
            `enterprise store instead, pass scope explicitly to plur_learn (available remote scopes: ${scopeList}).`
          : `\n\nRemote store scopes available: ${scopeList}. Set scope PER ENGRAM by content: when an engram is ` +
            `relevant to the team (engineering patterns, architecture decisions, project conventions), set scope to ` +
            `the matching remote scope in plur_learn. Personal preferences, local project details, and corrections ` +
            `specific to your workflow can be left unscoped — but note an unscoped write whose domain/tags ` +
            `confidently match a team scope's covers AUTO-ROUTES to that shared team store (the response reports ` +
            `\`routed\` when that happens); otherwise it lands at the unscoped default, "global" — the ` +
            `cross-project personal namespace. Do NOT rely on auto-routing for TEAM knowledge — set the matching ` +
            `scope explicitly; a weak or absent covers match falls back to "global" and never reaches the shared store.`

        try {
          // Company-server scope discovery runs in the background and never blocks session start.
          const background = serverEndpointKeys(plur)
          const endpoints = plur._distinctRemoteEndpoints()
          const legacy = isDiscoveryEnabled(plur) ? endpoints.filter(e => !background.has(normalizeEndpointUrl(e.url)) && !plur._withholdsServer(e.url)) : []
          const discoveries = legacy.length === 0 ? []
            : legacy.length === endpoints.length
            ? await plur.discoverRemoteScopes({ timeoutMs: 3000 })
            : (await Promise.all(legacy.map(e => plur.discoverRemoteScopes({ url: e.url, timeoutMs: 3000 })))).flat()
          plur.persistScopeMetadata(discoveries)
          const failures = discoveries.filter(d => !d.ok)
          if (failures.length > 0) {
            const authExpired = failures.some(f => /\b40[13]\b/.test(f.error ?? ''))
            const pending = await plur.outboxCount().catch(() => outbox_result?.failed ?? 0)
            const urls = [...new Set(failures.map(f => f.url))].join(', ')
            guide += authExpired
              ? `\n\n⚠️ ENTERPRISE STORE AUTH FAILED (token expired/invalid): ${urls}. ` +
                `Team-scoped engrams are NOT syncing` + (pending > 0 ? ` — ${pending} queued in the outbox` : '') +
                `. Reauth: open <host>/auth/github (or <host>/me/api-keys) in a browser, paste the token into ` +
                `~/.plur/config.yaml, then restart Claude/MCP. Queued engrams flush on the next session_start.`
              : `\n\n⚠️ ENTERPRISE STORE UNREACHABLE: ${urls}. ` +
                `Reads fall back to local; team-scoped writes queue in the outbox` +
                (pending > 0 ? ` (${pending} pending — inspect with plur_outbox, retry with plur_outbox {flush:true})` : '') +
                ` until it recovers. Check connectivity/VPN.`
          }
          const offerable = [...new Set(discoveries.filter(d => d.ok).flatMap(d => d.unregistered))].filter(isSharedScope)
          if (offerable.length > 0) {
            guide += `\n\n🔎 ${offerable.length} authorized scope(s) not yet registered. Tell the user they can run ` +
              `\`plur scopes\` to register or dismiss them per-scope (dismissed scopes stop being offered; ` +
              `\`plur scopes --reoffer\` re-surfaces them).`
          }
        } catch { /* discovery is best-effort — never block session_start */ }

        try {
          for (const t of plur.remoteTokenExpiries()) {
            const recovery = t.enterprise ? enterpriseRecoveryHint(t.url) : null
            if (t.expired) {
              guide += recovery
                ? `\n\n⚠️ Enterprise token for ${t.url} EXPIRED ${t.expiresAt ?? ''}. ${recovery}.`
                : `\n\n⚠️ Enterprise token for ${t.url} EXPIRED ${t.expiresAt ?? ''}. Reauth and restart to resume team sync.`
            } else if (typeof t.expiresInDays === 'number' && t.expiresInDays <= 7) {
              guide += recovery
                ? `\n\n⏳ Enterprise token for ${t.url} expires in ${t.expiresInDays}d. ${recovery}.`
                : `\n\n⏳ Enterprise token for ${t.url} expires in ${t.expiresInDays}d. Mint a fresh one (<host>/me/api-keys) before it lapses.`
            }
          }
        } catch { /* best-effort */ }
      }

      // A refused key or failed company-server check is always surfaced in the guide, never reported as ok.
      let server_discovery: ReturnType<typeof discoverySummary> = []
      try {
        server_discovery = discoverySummary(plur)
        for (const w of discoveryWarnings(server_discovery)) guide += `\n\n${w}`
      } catch { /* a status row is never worth failing session_start over */ }

      let server_status: string[] = []
      try {
        server_status = folderCtx?.serverStatus
          ? await folderCtx.serverStatus(explicit_default_scope ?? undefined)
          : await plur.serverSessionLines(process.cwd(), default_scope
            ? { mode: 'on', source: 'map', remoteAllowed: true, scope: default_scope } : undefined)
      } catch {
        server_status = ['PLUR → server · ⚠ cached status could not be read; run plur doctor']
      }
      for (const line of server_status) guide += `\n\n${line}`

      if (outbox_summary) {
        const lines = describeOutboxForSession(outbox_summary, { retryHint: 'the next session start or plur_sync', host: plur.remedyHost })
        if (lines.length) guide += `\n\n${lines.join('\n')}`
      }

      const semantic = plur.remedyHost === 'claude-desktop' ? null : semanticSearchNotice(session_id)
      if (semantic) guide += `\n\n${semantic}`

      const session_tool_profile = activeToolProfile()
      if (session_tool_profile !== 'full') {
        guide += `\n\nTool profile "${session_tool_profile}": most plur_* tools are not exposed by name — ` +
          'call them via plur_admin { action: "<tool name>", args: {...} } ' +
          '(send { action: "help" } for the full action list).'
      }

      const sessionResponse: Record<string, unknown> = {
        session_id,
        engrams: engrams ?? [],
        ...fromExtensions,
        store_stats,
        ...(store_errors ? { store_errors } : {}),
        guide,
        server_status,
        ...(remote_scopes.length > 0 ? { remote_scopes } : {}),
        ...(server_discovery.length > 0 ? { discovery: server_discovery } : {}),
        ...(default_scope ? { default_scope, scope_source } : {}),
        ...(default_domain ? { default_domain, domain_source: 'project-config' as const } : {}),
        ...(projectConfig.warning ? { project_config_warning: projectConfig.warning } : {}),
        remote: injectionReport.remote ?? { state: 'not_dialed', hosts: [] },
        results_complete: injectionReport.results_complete ?? false,
        ...(injectionReport.degraded_reason ? { degraded_reason: injectionReport.degraded_reason } : {}),
        ...(injectionReport.embedder_error ? { embedder_error: injectionReport.embedder_error } : {}),
        follow_up: store_stats.engram_count === 0
          ? 'This is a fresh store with 0 engrams. After your first exchange with the user, review what you learned and call plur_learn for any corrections, preferences, or patterns. Build the memory from this session.'
          : undefined,
        setup_hint: isFreshInstall && !remoteOnly && plur.remedyHost !== 'claude-desktop'
          ? 'IMPORTANT: For reliable memory injection, ask the user to run: npx @plur-ai/cli init — this installs Claude Code hooks that automatically inject engrams at conversation start and after context compaction. Without hooks, memory injection depends on you remembering to call plur_session_start.'
          : undefined,
        ...outboxFlush.fields,
        ...(outbox_needs ? {
          outbox_needs_action: { count: outbox_needs.needs_action, scopes: outbox_needs.scopes },
        } : {}),
        ...(version_warning ? { version_warning, version: VERSION } : {}),
        ...(remoteOnly ? {
          remote_only: {
            folder: remoteOnly.folder,
            scope: remoteOnly.scope,
            served: remoteOnlyStatus?.served ?? false,
            ...(remoteOnlyStatus?.host ? { host: remoteOnlyStatus.host } : {}),
            ...(remoteOnlyStatus?.reason ? { reason: remoteOnlyStatus.reason } : {}),
            ...(remoteOnlyNotice ? { notice: remoteOnlyNotice } : {}),
          },
        } : {}),
      }
      attachRemoteStoreDegradation(sessionResponse, plur)
      return fitSessionStartResponse(sessionResponse)
    },
  }
}
