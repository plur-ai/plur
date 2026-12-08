import { writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { homedir, platform } from 'os'
import {
  buildEnforcementHooks,
  buildInjectionHooks,
  mergeHookMaps,
  type HookLaunch,
} from '@plur-ai/gateway/harness'
import {
  canonicalize,
  claimSemanticSearchNotice,
  isDirectoryTrusted,
  readConfig,
  semanticSearchProblem,
  trustCommand,
} from '@plur-ai/core'
import { createPlur, type GlobalFlags } from '../../plur.js'
import { outputInfo, outputText } from '../../output.js'
import { CLI_VERSION } from '../../version.js'
import { plurRoot } from '../../lib/folder-gate.js'
import { recordInitProject } from '../../lib/init-projects.js'
import { installEmbedder } from '../../lib/embedder-install.js'
import { installBundledPacks } from '../../lib/bundled-packs.js'
import { resolveCliEntrypoint, resolveMcpEntrypoint } from '../../lib/entrypoints.js'
import {
  claudeHookSpec,
  claudeVersionOutput,
  hookCommandPrefix,
  resolveShortPath,
  useClaudeExecForm,
  windowsHookCommand,
  type StringHookHost,
} from '../../lib/hook-command.js'
import { buildMcpServerEntry, healPlurMcpEntry, mergePlurMcp } from '../../mcp-config.js'
import { opencodeConfigDir } from '../../opencode-config.js'
import { installClaudeMd } from './templates.js'
import { installShim, installSkills } from './shims.js'
import {
  installAntigravity,
  installClaudeCodeMcp,
  installClaudeHooks,
  installCodex,
  installCursor,
  installDesktopMcp,
  installOpencode,
  shouldSetupAntigravity,
  shouldSetupClaude,
  shouldSetupCodex,
  shouldSetupCursor,
  shouldSetupOpencode,
} from './harnesses.js'
import { promptIdentity, promptTelemetryOptIn } from './prompts.js'

/**
 * Top-level `plur init` orchestration and installation summary output.
 */

function installProjectConfig(args: string[]): string | null {
  const domainIdx = args.indexOf('--domain')
  const scopeIdx = args.indexOf('--scope')
  const domain = domainIdx >= 0 ? args[domainIdx + 1] : null
  const scope = scopeIdx >= 0 ? args[scopeIdx + 1] : null
  if (!domain && !scope) return null

  const configPath = join(process.cwd(), '.plur.yaml')
  const lines: string[] = ['# PLUR project defaults — read by hooks for automatic scoping']
  if (domain) lines.push(`domain: ${domain}`)
  if (scope) lines.push(`scope: ${scope}`)
  lines.push('')

  try {
    writeFileSync(configPath, lines.join('\n'))
  } catch (err) {
    throw new Error(`${configPath} could not be written (${(err as Error).message}). Nothing else was installed; fix it and re-run \`plur init\`.`)
  }
  return configPath
}

function findSettingsPath(_flags: GlobalFlags, args: string[]): string {
  if (args.includes('--project')) return join(process.cwd(), '.claude', 'settings.json')
  return join(homedir(), '.claude', 'settings.json')
}

function embedderSkip(args: string[], flags: GlobalFlags): string | null {
  if (args.includes('--no-embedder')) return '--no-embedder'
  if (/^(?:1|true|yes|on)$/i.test((process.env.PLUR_DISABLE_EMBEDDINGS ?? '').trim())) return 'PLUR_DISABLE_EMBEDDINGS'
  return readConfig(join(plurRoot(flags), 'config.yaml')).config.embeddings?.enabled === false ? 'embeddings are off in config.yaml' : null
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const noPrompt = args.includes('--no-prompt')
  const project = args.includes('--project')

  const projectConfigPath = installProjectConfig(args)
  const claude = shouldSetupClaude(args)
  if (project || shouldSetupCursor(args)) recordInitProject(process.cwd())

  const shim = installShim('hook')
  // Pinned fallback (never floating @latest).
  const npxCmd = `npx -y @plur-ai/cli@${CLI_VERSION}`
  const cmd = shim.shimPath ? hookCommandPrefix(shim.shimPath) : npxCmd
  const win32 = platform() === 'win32'

  let shortPathMemo: string | null | undefined
  const shortPath = (p: string): string | null => {
    if (shortPathMemo === undefined) shortPathMemo = resolveShortPath(p)
    return shortPathMemo
  }
  const stringHookCmd = (host: StringHookHost): string =>
    win32 && shim.shimPath ? windowsHookCommand(shim.shimPath, host, shortPath).command : cmd
  const claudeString = claude && win32 && shim.shimPath ? windowsHookCommand(shim.shimPath, 'codex', shortPath) : null
  const claudeExecForm = claudeString ? useClaudeExecForm(claudeVersionOutput(), claudeString.fallback) : true
  const hookLaunch: HookLaunch = (sub, ...extra) => claudeHookSpec({
    plat: platform(),
    shellCmd: cmd,
    node: process.execPath,
    cliEntry: shim.shimPath ? resolveCliEntrypoint() : null,
    execForm: claudeExecForm,
    stringCmd: claudeString?.command,
  }, sub, ...extra)

  const mcpShim = installShim('mcp')
  const PLUR_HOOKS_ENFORCEMENT = buildEnforcementHooks(hookLaunch)
  const PLUR_HOOKS_INJECTION = buildInjectionHooks(hookLaunch)

  const injectionPath = findSettingsPath(flags, args)
  const enforcementPath = join(homedir(), '.claude', 'settings.json')
  const samePath = canonicalize(injectionPath) === canonicalize(enforcementPath)

  let injectionHooksStatus = ''
  let enforcementHooksStatus = ''

  if (!claude) {
    // Nothing of Claude Code is written.
  } else if (samePath) {
    const r = installClaudeHooks(enforcementPath, mergeHookMaps(PLUR_HOOKS_ENFORCEMENT, PLUR_HOOKS_INJECTION), plurRoot(flags))
    injectionHooksStatus = r.status
    enforcementHooksStatus = r.status
  } else {
    enforcementHooksStatus = installClaudeHooks(enforcementPath, PLUR_HOOKS_ENFORCEMENT, plurRoot(flags)).status
    injectionHooksStatus = installClaudeHooks(injectionPath, PLUR_HOOKS_INJECTION, plurRoot(flags), (settings) => {
      if (!mergePlurMcp(settings as Record<string, unknown>)) healPlurMcpEntry(settings as Record<string, unknown>)
    }).status
  }

  // Contained: a refused ~/.claude.json must not abort the rest of the install.
  let mcpStatus = ''
  let mcpOk = true
  if (claude) try {
    const r = installClaudeCodeMcp()
    mcpStatus = r.status
    mcpOk = r.ok
  } catch (err: unknown) {
    mcpStatus = `FAILED (${(err as Error)?.message ?? 'unknown error'}) — Claude Code will not see PLUR's tools; fix it and re-run \`plur init\``
    mcpOk = false
  }

  const claudeMdStatus = claude ? installClaudeMd(project) : ''
  const desktopStatus = installDesktopMcp(args)

  // Each harness leg is contained so a failure in one never aborts the others.
  const containLeg = (label: string, fn: () => string): string => {
    try {
      return fn()
    } catch (err: unknown) {
      return `${label}: FAILED (${(err as Error)?.message ?? 'unknown error'}) — other integrations were still attempted; fix and re-run plur init`
    }
  }

  const agyStatus = shouldSetupAntigravity(args)
    ? containLeg('Antigravity', () => installAntigravity(stringHookCmd('agy'), project))
    : 'skipped (no ~/.gemini/antigravity-cli found — pass --antigravity to force, --no-antigravity to silence this)'

  const codexStatus = shouldSetupCodex(args)
    ? containLeg('Codex', () => installCodex(stringHookCmd('codex'), plurRoot(flags), args.includes('--keep-codex-mcp'), project))
    : 'skipped (no ~/.codex found — pass --codex to force, --no-codex to silence this)'

  const cursorStatus = shouldSetupCursor(args)
    ? containLeg('Cursor', () => installCursor(stringHookCmd('cursor'), plurRoot(flags)))
    : 'skipped (no .cursor/ dir found — pass --cursor to force, --no-cursor to silence this)'

  const opencodeStatus = shouldSetupOpencode(args)
    ? containLeg('Opencode', () => installOpencode(CLI_VERSION, !args.includes('--opencode'), !args.includes('--keep-opencode-plugin')))
    : args.includes('--no-opencode')
      ? 'Opencode: skipped (--no-opencode)'
      : `Opencode: skipped (no ${opencodeConfigDir()} found — pass --opencode to force, --no-opencode to silence this)`

  // Contained so an unwritable skills directory never aborts hooks or MCP setup.
  const skillsStatus = claude ? containLeg('Skills', () => installSkills(injectionPath)) : ''

  const entry = buildMcpServerEntry()

  outputInfo(claude ? 'PLUR installed for Claude Code.' : 'PLUR installed.', flags)
  outputInfo('', flags)
  outputInfo(`Hook binary: ${shim.status}${shim.shimPath ? ` (${shim.shimPath})` : ''}`, flags)
  if (claudeString) {
    outputInfo(claudeExecForm
      ? 'Claude Code hooks: exec form (node + CLI entry, no shell; needs Claude Code >= 2.1.139)'
      : `Claude Code hooks: unquoted command string (${claudeString.command}) — exec form needs Claude Code >= 2.1.139`, flags)
  }
  outputInfo(`MCP binary:  ${mcpShim.status}${mcpShim.shimPath ? ` (${mcpShim.shimPath})` : ''}`, flags)
  outputInfo('', flags)
  outputInfo(samePath || !claude
    ? 'Architecture: One global engram store (~/.plur/); all hooks in user settings, gated per folder by the folder map.'
    : 'Architecture: One global engram store (~/.plur/), enforcement hooks global, injection hooks project-scoped (--project). ' +
      'The MCP server is registered at user scope (~/.claude.json), so PLUR\'s tools appear in every project.', flags)
  outputInfo('Multi-project scoping via domain/scope fields on engrams, not separate installs.', flags)
  outputInfo('', flags)
  if (!claude) {
    outputInfo(args.includes('--no-claude') ? 'Claude Code: skipped (--no-claude)'
      : 'Claude Code: skipped (not found: no `claude` program and no ~/.claude — pass --claude to force)', flags)
  } else {
    outputInfo(skillsStatus, flags)
    outputInfo('', flags)
    outputInfo(`MCP server (plur): ${mcpStatus}`, flags)
    outputInfo(`  command: ${entry.command} ${entry.args.join(' ')}`, flags)
    outputInfo('', flags)
    outputInfo(`Enforcement hooks (4, always global): ${enforcementHooksStatus}`, flags)
    outputInfo('  SessionStart      — enforce plur_session_start before any work; on resume, re-ask the folder question', flags)
    outputInfo('  SessionEnd        — auto-close memory lifecycle (captures closing episode)', flags)
    outputInfo('  PreToolUse        — session guard (blocks tools until session started)', flags)
    outputInfo('  PostToolUse       — session sentinel (marks session as started)', flags)
    outputInfo('', flags)
    outputInfo(`Injection hooks (9): ${injectionHooksStatus}`, flags)
    outputInfo('  UserPromptSubmit  — inject engrams + auto-start session', flags)
    outputInfo('  SessionStart      — re-inject engrams after context compaction', flags)
    outputInfo('  PreToolUse        — contextual injection (plan mode, skills, agents)', flags)
    outputInfo('  PreToolUse        — observation capture for pattern learning', flags)
    outputInfo('  PostToolUse       — observation results capture', flags)
    outputInfo('  SubagentStart     — inject agent-scoped engrams into subagents', flags)
    outputInfo('  Stop              — learning reflection nudge (after corrections, preferences, decisions)', flags)
    outputInfo('', flags)
    outputInfo(`Enforcement file: ${enforcementPath}`, flags)
    if (!samePath) outputInfo(`Injection file:   ${injectionPath}`, flags)
  }
  outputInfo(`Claude Desktop:   ${desktopStatus}`, flags)
  outputInfo(codexStatus, flags)
  outputInfo(agyStatus, flags)
  outputInfo(cursorStatus, flags)
  outputInfo(opencodeStatus, flags)
  if (shouldSetupCursor(args)) {
    outputInfo('  Cursor gets a reduced tool set (~11 tools + plur_admin dispatch for the rest) to stay', flags)
    outputInfo('  under Cursor\'s ~40-tool-per-workspace limit — call plur_admin with { action, args } for', flags)
    outputInfo('  packs/sync/tensions/stores/timeline/etc. Run `plur doctor` any time to see current counts.', flags)
    outputInfo('  Note: the Claude Code hooks above are also active in this project — the two integrations', flags)
    outputInfo('  run independently and haven\'t been tested together.', flags)
    const cursorCmd = stringHookCmd('cursor')
    const bareCmd = cursorCmd.replace(/^&\s+/, '').replace(/"/g, '')
    if (bareCmd.startsWith('/') || /^[A-Za-z]:[\\/]/.test(bareCmd)) {
      outputInfo('  Committing .cursor/mcp.json / .cursor/hooks.json? Their command is this machine\'s local', flags)
      outputInfo(`  path (${cursorCmd}) — it won't exist on a teammate's machine or a fresh Background Agent VM.`, flags)
      outputInfo('  Run `plur init --cursor` there too: install the latest version globally; tool configs record the exact version.', flags)
    }
  }
  if (claude) outputInfo(`CLAUDE.md:        ${claudeMdStatus}`, flags)
  if (projectConfigPath) outputInfo(`Project config:   ${projectConfigPath}`, flags)
  outputInfo('', flags)
  if (claude) outputInfo('Enforcement hooks fire from any subdirectory; they silent-pass when plur is not configured.', flags)
  if (projectConfigPath && !isDirectoryTrusted(process.cwd(), plurRoot(flags))) {
    outputInfo('The .plur.yaml settings are not used yet: this folder is not trusted. To use them, run', flags)
    outputInfo(`  ${trustCommand(process.cwd(), plurRoot(flags)) ?? 'plur trust, in this folder'}`, flags)
    outputInfo('', flags)
  } else if (projectConfigPath) {
    outputInfo('Project scoping configured. Engrams learned in this project will', flags)
    outputInfo('be tagged automatically. Run `plur init --domain X --scope Y` in', flags)
    outputInfo('other projects to set their defaults.', flags)
    outputInfo('', flags)
  }
  outputInfo(`Restart ${claude ? 'Claude Code' : 'your editor'} to pick up the changes, then run \`plur doctor\` to verify.`, flags)
  if (args.includes('--packs')) {
    const server = resolveMcpEntrypoint()
    outputInfo(`Packs: ${server ? await installBundledPacks(join(dirname(dirname(server)), 'packs'), plurRoot(flags)) : 'no bundled packs found'}`, flags)
  }
  const embedderStatus = await installEmbedder({ skip: embedderSkip(args, flags), say: line => outputInfo(line, flags) })
  outputInfo(`Embedding library: ${embedderStatus}`, flags)
  if (semanticSearchProblem()) claimSemanticSearchNotice()
  try {
    const { semanticModelState } = await import('@plur-ai/core')
    if (await semanticModelState() === 'missing') {
      outputInfo('The embedding model is not downloaded yet: run `plur doctor` once to download it (~133 MB). Until then recall uses keyword search.', flags)
    }
  } catch { /* advisory only */ }
  if (args.includes('--codex') && (codexStatus.includes('FAILED') || codexStatus.includes('skipped —'))) process.exitCode = 1
  if (!mcpOk) {
    process.exitCode = 1
    outputText(`Not finished: Claude Code will not see PLUR's tools — the MCP server was ${mcpStatus}`)
  }

  // Telemetry opt-in: asked once; non-interactive installs are never opted in.
  const telemetryResult = await promptTelemetryOptIn({ noPrompt })
  outputInfo('', flags)
  if (telemetryResult === 'opted-in') {
    outputInfo('Telemetry: enabled (thank you — anonymous counts only, nothing leaves your machine before POST /v1/heartbeat).', flags)
    outputInfo('           Disable any time: plur telemetry off  or  set PLUR_TELEMETRY=off', flags)
  } else if (telemetryResult === 'opted-out') {
    outputInfo('Telemetry: disabled. Enable any time: plur telemetry on  or  set PLUR_TELEMETRY=on', flags)
    outputInfo('           See docs/telemetry-design.md for what is and is not collected.', flags)
  } else if (telemetryResult === 'non-interactive') {
    outputInfo('Telemetry: disabled (non-interactive install). Enable: set PLUR_TELEMETRY=on', flags)
    outputInfo('           See docs/telemetry-design.md for what is collected.', flags)
  }

  try {
    const plur = createPlur(flags)
    const identityResult = await promptIdentity({
      noPrompt,
      current: plur.identity(),
      setIdentity: (value: string) => { plur.setIdentity(value) },
    })
    if (identityResult === 'set') {
      outputInfo('', flags)
      outputInfo(`Identity:  ${plur.identity().identity} — memories you write will say so.`, flags)
      outputInfo('           Change it: plur identity <value>. Override once: plur learn --asserted-by <who>.', flags)
    } else if (identityResult === 'skipped' || identityResult === 'non-interactive') {
      outputInfo('', flags)
      outputInfo('Identity:  not set — memories are recorded as "unidentified".', flags)
      outputInfo('           That is fine until a memory leaves this machine. Set one: plur identity <value>', flags)
    }
  } catch { /* never fail init over identity */ }
}
