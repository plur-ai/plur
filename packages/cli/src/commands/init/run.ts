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
import { parseFlags, type FlagSpec, type FlagValues } from '../../lib/parse-flags.js'
import { buildMcpServerEntry, healPlurMcpEntry, mergePlurMcp } from '../../mcp-config.js'
import { opencodeConfigDir } from '../../opencode-config.js'
import { installClaudeMd } from './templates.js'
import { installShim, installSkills } from './shims.js'
import {
  installAntigravity,
  installClaudeCodeMcp,
  installClaudeHooks,
  installCodex,
  installCopilot,
  installCursor,
  installDesktopMcp,
  installOpencode,
  installVibe,
  migrateRepoHooks,
  shouldSetupAntigravity,
  shouldSetupClaude,
  shouldSetupCodex,
  shouldSetupCopilot,
  shouldSetupCursor,
  shouldSetupOpencode,
  shouldSetupVibe,
} from './harnesses.js'
import { promptIdentity, promptTelemetryOptIn } from './prompts.js'

/**
 * Top-level `plur init` orchestration and installation summary output.
 */

export const FLAG_SPEC = {
  agy: { flag: '--agy', kind: 'boolean' },
  antigravity: { flag: '--antigravity', kind: 'boolean' },
  claude: { flag: '--claude', kind: 'boolean' },
  codex: { flag: '--codex', kind: 'boolean' },
  cursor: { flag: '--cursor', kind: 'boolean' },
  copilot: { flag: '--copilot', kind: 'boolean' },
  desktop: { flag: '--desktop', kind: 'boolean' },
  domain: { flag: '--domain', kind: 'string' },
  global: { flag: '--global', kind: 'boolean' },
  keepCodexMcp: { flag: '--keep-codex-mcp', kind: 'boolean' },
  keepOpencodePlugin: { flag: '--keep-opencode-plugin', kind: 'boolean' },
  noAntigravity: { flag: '--no-antigravity', kind: 'boolean' },
  noClaude: { flag: '--no-claude', kind: 'boolean' },
  noCodex: { flag: '--no-codex', kind: 'boolean' },
  noCursor: { flag: '--no-cursor', kind: 'boolean' },
  noDesktop: { flag: '--no-desktop', kind: 'boolean' },
  noEmbedder: { flag: '--no-embedder', kind: 'boolean' },
  noCopilot: { flag: '--no-copilot', kind: 'boolean' },
  noVscode: { flag: '--no-vscode', kind: 'boolean' },
  noVibe: { flag: '--no-vibe', kind: 'boolean' },
  noOpencode: { flag: '--no-opencode', kind: 'boolean' },
  noPrompt: { flag: '--no-prompt', kind: 'boolean' },
  opencode: { flag: '--opencode', kind: 'boolean' },
  packs: { flag: '--packs', kind: 'boolean' },
  project: { flag: '--project', kind: 'boolean' },
  scope: { flag: '--scope', kind: 'string' },
  vscode: { flag: '--vscode', kind: 'boolean' },
  vibe: { flag: '--vibe', kind: 'boolean' },
} as const satisfies FlagSpec

type InitValues = FlagValues<typeof FLAG_SPEC>

function installProjectConfig(domain: string | undefined, scope: string | undefined): string | null {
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

function embedderSkip(noEmbedder: boolean, flags: GlobalFlags): string | null {
  if (noEmbedder) return '--no-embedder'
  if (/^(?:1|true|yes|on)$/i.test((process.env.PLUR_DISABLE_EMBEDDINGS ?? '').trim())) return 'PLUR_DISABLE_EMBEDDINGS'
  return readConfig(join(plurRoot(flags), 'config.yaml')).config.embeddings?.enabled === false ? 'embeddings are off in config.yaml' : null
}

function buildHookLaunchers(claude: boolean, shim: ReturnType<typeof installShim>) {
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

  return { stringHookCmd, claudeString, claudeExecForm, hookLaunch }
}

/** Contain each harness leg so a failure in one never aborts the others. */
function containLeg(label: string, fn: () => string): string {
  try {
    return fn()
  } catch (err: unknown) {
    return `${label}: FAILED (${(err as Error)?.message ?? 'unknown error'}) — other integrations were still attempted; fix and re-run plur init`
  }
}

function installClaudeIntegration(opts: {
  claude: boolean
  project: boolean
  injectionPath: string
  enforcementPath: string
  samePath: boolean
  hookLaunch: HookLaunch
  flags: GlobalFlags
}) {
  const { claude, project, injectionPath, enforcementPath, samePath, hookLaunch, flags } = opts
  const enforcementHooks = buildEnforcementHooks(hookLaunch)
  const injectionHooks = buildInjectionHooks(hookLaunch)

  let injectionHooksStatus = ''
  let enforcementHooksStatus = ''
  let repoMigration: string | null = null
  if (!claude) {
    // Nothing of Claude Code is written.
  } else if (samePath) {
    const r = installClaudeHooks(enforcementPath, mergeHookMaps(enforcementHooks, injectionHooks), plurRoot(flags))
    injectionHooksStatus = r.status
    enforcementHooksStatus = r.status
    // Once user settings carry the hooks, a folder that still has them from an older install hands them over.
    // Contained like the other legs: a failure here (a read-only file) is reported and init does the rest.
    if (r.ok) {
      try {
        repoMigration = migrateRepoHooks(enforcementPath)
      } catch (err: unknown) {
        repoMigration = `FAILED (${(err as Error)?.message ?? 'unknown error'}) — PLUR's hooks are still in ` +
          `${join(process.cwd(), '.claude', 'settings.json')} as well as in user settings; fix it and re-run \`plur init\``
      }
    }
  } else {
    enforcementHooksStatus = installClaudeHooks(enforcementPath, enforcementHooks, plurRoot(flags)).status
    injectionHooksStatus = installClaudeHooks(injectionPath, injectionHooks, plurRoot(flags), (settings) => {
      if (!mergePlurMcp(settings as Record<string, unknown>)) healPlurMcpEntry(settings as Record<string, unknown>)
    }).status
  }

  // Contained: a refused ~/.claude.json must not abort the rest of the install.
  let mcpStatus = ''
  let mcpOk = true
  if (claude) try {
    const r = installClaudeCodeMcp(enforcementPath)
    mcpStatus = r.status
    mcpOk = r.ok
  } catch (err: unknown) {
    mcpStatus = `FAILED (${(err as Error)?.message ?? 'unknown error'}) — Claude Code will not see PLUR's tools; fix it and re-run \`plur init\``
    mcpOk = false
  }

  const claudeMdStatus = claude ? installClaudeMd(project) : ''
  // Contained: an unwritable skills directory never aborts the hooks and MCP registration.
  const skillsStatus = claude ? containLeg('Skills', () => installSkills(injectionPath)) : ''
  return { injectionHooksStatus, enforcementHooksStatus, repoMigration, mcpStatus, mcpOk, claudeMdStatus, skillsStatus }
}

interface InitSummary {
  args: string[]
  v: InitValues
  flags: GlobalFlags
  claude: boolean
  samePath: boolean
  injectionPath: string
  enforcementPath: string
  projectConfigPath: string | null
  shim: ReturnType<typeof installShim>
  mcpShim: ReturnType<typeof installShim>
  claudeString: { command: string } | null
  claudeExecForm: boolean
  stringHookCmd: (host: StringHookHost) => string
  claudeRes: ReturnType<typeof installClaudeIntegration>
  desktopStatus: string
  codexStatus: string
  agyStatus: string
  cursorStatus: string
  opencodeStatus: string
  vibeStatus: string
  copilotStatus: string
}

function printClaudeDetails(s: InitSummary): void {
  const { flags, claude, v, samePath, injectionPath, enforcementPath, claudeRes } = s
  const entry = buildMcpServerEntry()
  if (!claude) {
    outputInfo(v.noClaude ? 'Claude Code: skipped (--no-claude)'
      : 'Claude Code: skipped (not found: no `claude` program and no ~/.claude — pass --claude to force)', flags)
    return
  }
  outputInfo(claudeRes.skillsStatus, flags)
  outputInfo('', flags)
  outputInfo(`MCP server (plur): ${claudeRes.mcpStatus}`, flags)
  outputInfo(`  command: ${entry.command} ${entry.args.join(' ')}`, flags)
  outputInfo('', flags)
  outputInfo(`Enforcement hooks (4, always global): ${claudeRes.enforcementHooksStatus}`, flags)
  outputInfo('  SessionStart      — enforce plur_session_start before any work; on resume, re-ask the folder question', flags)
  outputInfo('  SessionEnd        — auto-close memory lifecycle (captures closing episode)', flags)
  outputInfo('  PreToolUse        — session guard (blocks tools until session started)', flags)
  outputInfo('  PostToolUse       — session sentinel (marks session as started)', flags)
  outputInfo('', flags)
  outputInfo(`Injection hooks (9): ${claudeRes.injectionHooksStatus}`, flags)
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
  if (claudeRes.repoMigration) outputInfo(`This repo:        ${claudeRes.repoMigration}`, flags)
}

function printInitSummary(s: InitSummary): void {
  const { args, flags, claude, samePath, projectConfigPath, shim, mcpShim, claudeString, claudeExecForm } = s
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
  printClaudeDetails(s)
  outputInfo(`Claude Desktop:   ${s.desktopStatus}`, flags)
  outputInfo(s.codexStatus, flags)
  outputInfo(s.agyStatus, flags)
  outputInfo(s.cursorStatus, flags)
  outputInfo(s.opencodeStatus, flags)
  outputInfo(s.vibeStatus, flags)
  outputInfo(s.copilotStatus, flags)
  if (shouldSetupCursor(args)) {
    outputInfo('  Cursor gets a reduced tool set (~11 tools + plur_admin dispatch for the rest) to stay', flags)
    outputInfo('  under Cursor\'s ~40-tool-per-workspace limit — call plur_admin with { action, args } for', flags)
    outputInfo('  packs/sync/tensions/stores/timeline/etc. Run `plur doctor` any time to see current counts.', flags)
    outputInfo('  Note: the Claude Code hooks above are also active in this project — the two integrations', flags)
    outputInfo('  run independently and haven\'t been tested together.', flags)
    const cursorCmd = s.stringHookCmd('cursor')
    const bareCmd = cursorCmd.replace(/^&\s+/, '').replace(/"/g, '')
    if (bareCmd.startsWith('/') || /^[A-Za-z]:[\\/]/.test(bareCmd)) {
      outputInfo('  Committing .cursor/mcp.json / .cursor/hooks.json? Their command is this machine\'s local', flags)
      outputInfo(`  path (${cursorCmd}) — it won't exist on a teammate's machine or a fresh Background Agent VM.`, flags)
      outputInfo('  Run `plur init --cursor` there too: install the latest version globally; tool configs record the exact version.', flags)
    }
  }
  if (claude) outputInfo(`CLAUDE.md:        ${s.claudeRes.claudeMdStatus}`, flags)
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
}

async function runPostInitSteps(v: InitValues, flags: GlobalFlags, codexStatus: string, mcpOk: boolean, mcpStatus: string): Promise<void> {
  if (v.packs) {
    const server = resolveMcpEntrypoint()
    outputInfo(`Packs: ${server ? await installBundledPacks(join(dirname(dirname(server)), 'packs'), plurRoot(flags)) : 'no bundled packs found'}`, flags)
  }
  const embedderStatus = await installEmbedder({ skip: embedderSkip(v.noEmbedder, flags), say: line => outputInfo(line, flags) })
  outputInfo(`Embedding library: ${embedderStatus}`, flags)
  if (semanticSearchProblem()) claimSemanticSearchNotice()
  try {
    const { semanticModelState } = await import('@plur-ai/core')
    if (await semanticModelState() === 'missing') {
      outputInfo('The embedding model is not downloaded yet: run `plur doctor` once to download it (~133 MB). Until then recall uses keyword search.', flags)
    }
  } catch { /* advisory only */ }
  if (v.codex && (codexStatus.includes('FAILED') || codexStatus.includes('skipped —'))) process.exitCode = 1
  if (!mcpOk) {
    process.exitCode = 1
    outputText(`Not finished: Claude Code will not see PLUR's tools — the MCP server was ${mcpStatus}`)
  }

  // Telemetry opt-in: asked once; non-interactive installs are never opted in.
  const telemetryResult = await promptTelemetryOptIn({ noPrompt: v.noPrompt })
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
      noPrompt: v.noPrompt,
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

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  const v = parsed.values
  const project = v.project

  const projectConfigPath = installProjectConfig(v.domain, v.scope)
  const claude = shouldSetupClaude(args)
  if (project || shouldSetupCursor(args)) recordInitProject(process.cwd())

  const shim = installShim('hook')
  const mcpShim = installShim('mcp')
  const { stringHookCmd, claudeString, claudeExecForm, hookLaunch } = buildHookLaunchers(claude, shim)

  const injectionPath = project ? join(process.cwd(), '.claude', 'settings.json') : join(homedir(), '.claude', 'settings.json')
  const enforcementPath = join(homedir(), '.claude', 'settings.json')
  const samePath = canonicalize(injectionPath) === canonicalize(enforcementPath)

  const claudeRes = installClaudeIntegration({ claude, project, injectionPath, enforcementPath, samePath, hookLaunch, flags })
  const desktopStatus = installDesktopMcp(args)

  const agyStatus = shouldSetupAntigravity(args)
    ? containLeg('Antigravity', () => installAntigravity(stringHookCmd('agy'), project))
    : 'skipped (no ~/.gemini/antigravity-cli found — pass --antigravity to force, --no-antigravity to silence this)'
  const codexStatus = shouldSetupCodex(args)
    ? containLeg('Codex', () => installCodex(stringHookCmd('codex'), plurRoot(flags), v.keepCodexMcp, project))
    : 'skipped (no ~/.codex found — pass --codex to force, --no-codex to silence this)'
  const cursorStatus = shouldSetupCursor(args)
    ? containLeg('Cursor', () => installCursor(stringHookCmd('cursor'), plurRoot(flags)))
    : 'skipped (no .cursor/ dir found — pass --cursor to force, --no-cursor to silence this)'
  const opencodeStatus = shouldSetupOpencode(args)
    ? containLeg('Opencode', () => installOpencode(CLI_VERSION, !v.opencode, !v.keepOpencodePlugin))
    : v.noOpencode
      ? 'Opencode: skipped (--no-opencode)'
      : `Opencode: skipped (no ${opencodeConfigDir()} found — pass --opencode to force, --no-opencode to silence this)`

  const vibeStatus = shouldSetupVibe(args)
    ? containLeg('Vibe', () => installVibe(stringHookCmd('agy'), project)) // Vibe on Windows runs hooks through cmd, as Antigravity does
    : 'Vibe: skipped (no ~/.vibe found — pass --vibe to force, --no-vibe to silence this)'
  const copilotStatus = shouldSetupCopilot(args)
    ? containLeg('Copilot', () => installCopilot(stringHookCmd('codex'), project))
    : 'Copilot (VS Code and Copilot CLI): skipped (neither found — pass --vscode or --copilot to force, --no-copilot to silence this)'

  printInitSummary({
    args, v, flags, claude, samePath, injectionPath, enforcementPath, projectConfigPath,
    shim, mcpShim, claudeString, claudeExecForm, stringHookCmd,
    claudeRes, desktopStatus, codexStatus, agyStatus, cursorStatus, opencodeStatus, vibeStatus, copilotStatus,
  })
  await runPostInitSteps(v, flags, codexStatus, claudeRes.mcpOk, claudeRes.mcpStatus)
}
