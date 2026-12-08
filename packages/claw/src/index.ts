import { PlurContextEngine, requesterOf, type PlurContextEngineOptions } from './context-engine.js'
import { ensureSystemPrompt, PLUR_SYSTEM_SECTION } from './system-prompt.js'
import { join } from 'path'
import { semanticSearchProblem, checkForUpdate, formatUpdateCheckFailure, CapabilityCanary, recordEvent, flushIfNeeded, registerFlushOnExit, shortPackIntegrity, renderMemoryBlock, serveMarkText, plurRoot } from '@plur-ai/core'
import { CLAW_VERSION } from './version.js'

// Telemetry is core's module, not a copy, so the heartbeat endpoint cannot
// drift. `packageVersion` keeps the payload reporting the claw version rather
// than core's.
const TELEMETRY = { packageVersion: CLAW_VERSION }

// When recordEvent rolls the day, ship yesterday's pending snapshot
// immediately. Without this, a long-lived plugin process would only flush on
// `beforeExit`, which can be days away.
function maybeFlushAfter(rolledOver: boolean): void {
  if (rolledOver) void flushIfNeeded(TELEMETRY).catch(() => {})
}

// Re-export everything consumers might need
export { PlurContextEngine, type PlurContextEngineOptions }
export { ensureSystemPrompt, PLUR_SYSTEM_SECTION }
export type {
  ContextEngine, AssembleResult, IngestResult, CompactResult, BootstrapResult,
  AgentMessage,
} from './types.js'

// Shared engine singleton
let engine: PlurContextEngine | null = null
function getEngine(path: string, folder?: string): PlurContextEngine {
  // No injection_budget: the engine uses config.yaml `injection_budget`, the
  // same budget as every harness (#2001).
  if (!engine) engine = new PlurContextEngine({ path, auto_learn: true, auto_capture: true, folder })
  return engine
}

/**
 * PLUR OpenClaw Plugin — default export, the entry point loaded after
 * `openclaw plugins install @plur-ai/claw`. Registers the ContextEngine, event
 * hooks (before_prompt_build recall, agent_end capture), SYSTEM.md setup and
 * the service lifecycle. Tools and slash commands come from the .mjs wrapper
 * (it needs OpenClaw's TypeBox); this export works without TypeBox.
 */
const plugin = {
  id: 'plur-claw',
  name: 'PLUR Memory Engine',
  description: 'Persistent, learnable memory for OpenClaw agents. Local-first, no cloud required.',
  version: CLAW_VERSION,
  kind: 'memory' as const,

  register(api: any) {
    const cfg = api.pluginConfig || {}
    const path = plurRoot(cfg.path)

    // 1. Auto-setup SYSTEM.md
    const workspacePath = api.config?.agents?.defaults?.workspace || `${process.env.HOME || '/root'}/.openclaw/workspace`
    try {
      const result = ensureSystemPrompt(workspacePath)
      const backup = result.backup ? ` (backup: ${result.backup})` : ''
      if (result.appended) api.logger.info(`PLUR: appended memory instructions to ${result.path}${backup}`)
      else if (result.updated) api.logger.info(`PLUR: updated memory instructions in ${result.path}${backup}`)
      else if (result.notWritten) api.logger.warn(`PLUR: memory instructions not written to ${result.path}: ${result.notWritten}`)
      else api.logger.info(`PLUR: memory instructions up to date`)
      if (result.closedOpenBlock) {
        api.logger.info(`PLUR: closed the ${result.closedOpenBlock === 'fence' ? 'code block' : 'HTML comment'} left open at the end of ${result.path} before adding the memory instructions`)
      }
      if (result.keptSections > 0) {
        api.logger.warn(`PLUR: left ${result.keptSections} older "## PLUR Memory System" section(s) in ${result.path} untouched because they have text PLUR did not write — remove them yourself once you have kept what you need`)
      }
    } catch (err: any) {
      api.logger.warn(`PLUR: could not update SYSTEM.md: ${err.message}`)
    }

    // 2. Run setup if config is incomplete (idempotent, skips if already configured)
    import('./setup.js').then(({ runSetup }) => {
      const report = runSetup()
      const enabled = report.steps.find((s: any) => s.step === 'plugin_enabled')
      const slotted = report.steps.find((s: any) => s.step === 'slot_selected')
      if (enabled?.status === 'ok' || slotted?.status === 'ok') {
        api.logger.info('PLUR: auto-configured openclaw.json (memory slot + MCP server)')
      }
    }).catch((err: any) => {
      api.logger.debug(`PLUR: setup skipped: ${err.message}`)
    })

    // 3. Register context engine
    api.registerContextEngine('plur', async () => {
      const e = getEngine(path, workspacePath)
      api.logger.info(`PLUR ContextEngine — engrams: ${(await e.plur.status()).engram_count}`)
      return e
    })

    // 4. Event hooks (alongside ContextEngine for redundancy)
    const canary = new CapabilityCanary({ threshold: 3 })
    canary.expect({
      id: 'agent_end',
      description: 'Learning from conversations',
      fix: 'openclaw config set plugins.entries.plur-claw.hooks.allowConversationAccess true --strict-json && openclaw gateway restart',
    })

    api.on('before_prompt_build', async (event: any, ctx: any) => {
      canary.tick()
      const e = getEngine(path, workspacePath)
      const task = typeof event?.prompt === 'string' ? event.prompt : ''
      if (!task || e.paused(ctx?.workspaceDir ?? workspacePath)) return
      // #2001: pins with EVERY block. OpenClaw does not keep what this hook
      // returns: prependContext is applied by a temporary model-prompt
      // transform on the active turn, the transcript keeps the user's own
      // text, and the hidden runtime-context message is removed after the
      // prompt (openclaw: installModelPromptTransform /
      // installRuntimeContextMessageForPrompt). The previous turn's pins are
      // gone, so each block carries them. Budget: config.yaml injection_budget.
      const injection = await e.plur.inject(task, { budget: e.plur.injectionBudget(), include_pinned: true, requester: requesterOf(ctx?.sessionKey) })
      maybeFlushAfter(recordEvent('recall'))
      const lines: string[] = []
      const warnings = await canary.warnings()
      if (warnings) lines.push(warnings)
      if (injection.count > 0) {
        // Every section, constraints first, as assemble() renders them; the
        // constraints section (where locked and pinned rules land) was dropped.
        const block = renderMemoryBlock({ injection })
        if (block) lines.push('<plur-memory>', block, '</plur-memory>')
      }
      if (lines.length === 0) return
      return { prependContext: lines.join('\n') }
    })

    api.on('agent_end', (event: any, ctx: any) => {
      canary.signal('agent_end')
      const e = getEngine(path, workspacePath)
      const messages = event?.messages
      if (e.paused(ctx?.workspaceDir ?? workspacePath)) return
      if (Array.isArray(messages) && messages.length > 0) {
        const last = messages[messages.length - 1]
        const content = typeof last?.content === 'string' ? last.content :
          Array.isArray(last?.content) ? last.content.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('\n') : ''
        if (content.length > 10) {
          const summary = content.replace(/<plur-memory>[\s\S]*?<\/plur-memory>/g, '').trim().slice(0, 200) || 'Turn completed'
          e.plur.capture(summary, { agent: 'openclaw', session_id: ctx?.sessionId })
        }
      }
    })

    // 5. Slash commands
    if (typeof api.registerCommand === 'function') {
      api.registerCommand({
        name: 'learn',
        // What it saves is injected into the owner's sessions.
        requiredScopes: ['operator.admin'],
        description: 'Save something to PLUR memory',
        acceptsArgs: true,
        handler: async (ctx: any) => {
          if (!ctx.args?.trim()) return { text: 'Usage: /learn <statement to remember>' }
          const paused = getEngine(path, workspacePath).paused()
          if (paused) return { text: paused }
          const engram = await getEngine(path, workspacePath).plur.learn(ctx.args.trim(), { source: 'openclaw:slash', rationale: 'user explicitly saved via /learn command' })
          maybeFlushAfter(recordEvent('learn'))
          return { text: `Remembered: "${ctx.args.trim()}" (${engram.id})` }
        },
      })

      api.registerCommand({
        name: 'recall',
        // OpenClaw passes ctx.senderIsOwner only to commands that declare requiredScopes;
        // without it the owner check below never sees true. operator.read is the least scope,
        // and chat-channel owners pass it without a gateway scope context.
        requiredScopes: ['operator.read'],
        description: 'Search PLUR memories',
        acceptsArgs: true,
        handler: async (ctx: any) => {
          if (!ctx.args?.trim()) return { text: 'Usage: /recall <search query>' }
          const paused = getEngine(path, workspacePath).paused()
          if (paused) return { text: paused }
          const results = await getEngine(path, workspacePath).plur.recall(ctx.args.trim(), { limit: 10 })
          maybeFlushAfter(recordEvent('recall'))
          if (!Array.isArray(results) || !results.length) return { text: 'No matching memories.' }
          // security audit 2026-11-06: non-owners get a count only; /sync, /packs, /forget need operator.admin
          if (ctx.senderIsOwner !== true) return { text: `Found ${results.length} memories. Only the owner can see their text here.` }
          return { text: `Found ${results.length} memories:\n${results.map((r: any, i: number) => `${i + 1}. [${r.id}] ${r.statement}${serveMarkText(r)}`).join('\n')}` }
        },
      })

      api.registerCommand({
        name: 'forget',
        requiredScopes: ['operator.admin'],
        description: 'Retire a PLUR memory by ID',
        acceptsArgs: true,
        handler: async (ctx: any) => {
          if (!ctx.args?.trim()) return { text: 'Usage: /forget <engram-id>' }
          const paused = getEngine(path, workspacePath).paused()
          if (paused) return { text: paused }
          // force: an explicit forget by the user, like `plur forget` and MCP plur_forget.
          // Without it a memory saved several times only loses one count and stays active.
          try {
            await getEngine(path, workspacePath).plur.forget(ctx.args.trim(), undefined, { force: true })
          } catch (err) {
            // A locked memory: the reply names the command the owner runs.
            if ((err as { code?: unknown })?.code === 'memory-locked') return { text: (err as Error).message }
            throw err
          }
          return { text: `Retired: ${ctx.args.trim()}` }
        },
      })

      api.registerCommand({
        name: 'sync',
        requiredScopes: ['operator.admin'],
        description: 'Sync PLUR memories across devices via git',
        acceptsArgs: true,
        handler: async (ctx: any) => {
          const paused = getEngine(path, workspacePath).paused()
          if (paused) return { text: paused }
          const remote = ctx.args?.trim() || undefined
          const result = await getEngine(path, workspacePath).plur.sync(remote)
          return { text: `Sync: ${result.action}${result.message ? ` — ${result.message}` : ''}` }
        },
      })

      api.registerCommand({
        name: 'sync-status',
        // It shows the address of the git remote.
        requiredScopes: ['operator.admin'],
        description: 'Check PLUR sync status',
        acceptsArgs: false,
        handler: () => {
          const status = getEngine(path, workspacePath).plur.syncStatus()
          const parts = [`Sync status: ${status.initialized ? 'initialized' : 'not initialized'}`]
          if (status.remote) parts.push(`Remote: ${status.remote}`)
          if (status.dirty) parts.push('(uncommitted changes)')
          if (status.ahead) parts.push(`${status.ahead} ahead`)
          if (status.behind) parts.push(`${status.behind} behind`)
          return { text: parts.join('\n') }
        },
      })

      api.registerCommand({
        name: 'packs',
        requiredScopes: ['operator.admin'],
        description: 'Manage knowledge packs: list, install <path>, uninstall <name>',
        acceptsArgs: true,
        handler: async (ctx: any) => {
          const args = (ctx.args?.trim() || '').split(/\s+/)
          const sub = args[0] || 'list'
          const e = getEngine(path, workspacePath)

          if (sub === 'list') {
            const packs = e.plur.listPacks()
            if (!packs.length) return { text: 'No packs installed.' }
            return { text: packs.map((p: any) => `${p.name} v${p.manifest?.version ?? '?'} (${p.engram_count} engrams)${p.integrity ? ` [${shortPackIntegrity(p.integrity)}]` : ''}${p.baseline === 'carried-from-v1' ? ' (baseline carried from v1, not checked again against its source)' : ''}`).join('\n') }
          }
          const paused = e.paused()
          if (paused) return { text: paused }
          if (sub === 'install' && args[1]) {
            const result = await e.plur.installPack(args[1], { requireIntegrity: true })
            let text = `Installed "${result.name}": ${result.installed} engrams`
            if (result.conflicts?.length) text += `\n${result.conflicts.length} conflicts detected — use /recall to review`
            return { text }
          }
          if ((sub === 'uninstall' || sub === 'remove') && args[1]) {
            const result = e.plur.uninstallPack(args[1])
            return { text: `Uninstalled "${result.name}": ${result.engram_count} engrams removed` }
          }
          return { text: 'Usage: /packs [list | install <path> | uninstall <name>]' }
        },
      })
    }

    // 6. MCP server registration is handled entirely by setup.ts, which writes
    //    mcp.servers.plur into the OpenClaw config (see setup.ts, "Configure MCP
    //    server for agent-callable tools").
    //
    //    Do not call `api.registerMcpServer` here, even behind a `typeof`
    //    guard: it is not part of the OpenClaw plugin API, and the ClawHub
    //    Plugin Inspector scans the built bundle for registration names
    //    statically and refuses to publish a plugin that calls an unknown
    //    registrar (`unknown-registration-name`).

    // 7. CLI commands
    if (typeof api.registerCli === 'function') {
      api.registerCli((cliCtx: any) => {
        const cmd = cliCtx.program
          .command('plur')
          .description('PLUR memory management')
          .action(async () => {
            const s = await getEngine(path, workspacePath).plur.status()
            console.log(`PLUR Memory Status:`)
            console.log(`  Engrams: ${s.engram_count}`)
            console.log(`  Episodes: ${s.episode_count}`)
            console.log(`  Packs: ${s.pack_count}`)
            console.log(`  Storage: ${s.storage_root}`)
            const semantic = semanticSearchProblem()
            if (semantic) console.log(`  Search: ${semantic}`)
          })
        cmd
          .command('sync [remote]')
          .description('Sync memories via git')
          .action(async (remote?: string) => {
            if (getEngine(path, workspacePath).paused()) return
            const result = await getEngine(path, workspacePath).plur.sync(remote)
            console.log(`Sync: ${result.action}${result.message ? ` — ${result.message}` : ''}`)
          })
      }, { commands: ['plur'] })
    }

    // 8. Service lifecycle
    api.registerService({
      id: 'plur-claw',
      start: () => api.logger.info(`PLUR: started (path: ${path})`),
      stop: () => api.logger.info('PLUR: stopped'),
    })

    // 9. Telemetry flush on process exit (no-op when PLUR_TELEMETRY != 'on').
    // beforeExit fires once per long-lived OpenClaw process — flushes yesterday's
    // counters to the heartbeat endpoint when day-rollover left a snapshot behind.
    registerFlushOnExit(TELEMETRY)

    const semantic = semanticSearchProblem(path)
    if (semantic) api.logger.warn(`PLUR: ${semantic}`)
    api.logger.info(`PLUR registered: context engine + hooks + slash commands + CLI`)

    // Non-blocking version check, once at register. When it cannot connect the
    // process is offline and no further update check is attempted. The answer
    // is kept in the store, so a restart within its TTL asks npm nothing.
    checkForUpdate('@plur-ai/claw', plugin.version, (r) => {
      if (r.updateAvailable) {
        api.logger.warn(`PLUR update available: ${r.current} → ${r.latest}. Run: npm update @plur-ai/claw`)
      }
      const failure = formatUpdateCheckFailure(r)
      if (failure) api.logger.warn(`PLUR: ${failure}`)
    }, { cacheFile: join(path, 'cache', 'update-check.json') })
  },
}

export default plugin
