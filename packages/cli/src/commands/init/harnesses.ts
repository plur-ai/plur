import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'fs'
import { execFileSync, type ExecFileSyncOptions } from 'child_process'
import { dirname, join } from 'path'
import { homedir } from 'os'
import {
  flatHooksShapeProblem,
  hooksShapeExpectation,
  hooksShapeProblem,
  type HookEntry,
} from '@plur-ai/gateway/harness'
import {
  backupFile,
  canonicalize,
  hasStandaloneMarker,
  isShippedText,
  pruneBackups,
  registerClaudeUserMcp,
  SHIPPED_CURSOR_RULES,
  writeWithBackup,
} from '@plur-ai/core'
import { CLI_VERSION } from '../../version.js'
import { updateCodexRegistration } from '../../codex-config.js'
import { recordHookInstall } from '../../lib/hook-runs.js'
import { unsafeComponentUnder } from '../../lib/no-follow-write.js'
import { claudeVersionOutput, isPlurHookSpec } from '../../lib/hook-command.js'
import { hasPlurNestedHooks, mergeNestedHooks, readJsonObjectForWrite, stripPlurNestedHooks } from '../../lib/hook-config-io.js'
import { spawnResolved } from '../../lib/command-spawn.js'
import { codexTomlSnippet, resolveCodexBinary, type CodexBinary } from '../../lib/codex-binary.js'
import {
  agyHooksConfigPath,
  agyMcpConfigPath,
  buildMcpServerEntry,
  claudeCodeUserConfigPath,
  claudeDesktopConfigPath,
  codexConfigTomlPath,
  codexHome,
  codexHooksConfigPath,
  cursorProjectHooksConfigPath,
  cursorProjectMcpConfigPath,
  cursorRulesPath,
  healPlurMcpEntry,
  installJsonMcpServer,
  readConfigForWrite,
} from '../../mcp-config.js'
import {
  buildCursorHooks,
  hasPlurCursorHooks,
  mergeCursorHooks,
  readCursorHooksConfig,
  writeCursorHooksConfig,
} from '../../cursor-hooks.js'
import {
  buildCodexHooks,
  hasPlurCodexHooks,
  mergeCodexHooks,
  readCodexHooksConfig,
  writeCodexHooksConfig,
} from '../../codex-hooks.js'
import {
  AGY_HOOK_SET_NAME,
  buildAgyHookSet,
  hasPlurAgyHooks,
  mergeAgyHooks,
  readAgyHooksConfig,
  writeAgyHooksConfig,
} from '../../antigravity-hooks.js'
import {
  opencodeConfigDir,
  opencodeConfigPath,
  opencodeMcpCommand,
  opencodeMcpNote,
  writeOpencodeConfig,
} from '../../opencode-config.js'
import { buildCopilotHooks, copilotDetected, copilotHooksPath, copilotInstructionsPath, copilotMcpPath } from '../../copilot-config.js'
import { installVibeHooks, installVibeMcp } from '../../vibe-config.js'
import { vibeConfigPath, vibeHome, vibeHooksPath } from '../../lib/vibe-paths.js'
import {
  CURSOR_RULE_CONTENT,
  installAgentsMd,
  PLUR_INSTRUCTIONS_MARKER,
} from './templates.js'

/**
 * Per-editor/harness installers for `plur init` (Claude Code, Claude Desktop,
 * Cursor, Codex, Antigravity, OpenCode, Mistral Vibe, and GitHub Copilot CLI).
 */

export interface Settings {
  hooks?: Record<string, HookEntry[]>
  mcpServers?: Record<string, unknown>
  [key: string]: unknown
}

export const CURSOR_GITIGNORE_LINES = ['.cursor/rules/plur-context.mdc', '.cursor/rules/plur-reminder.mdc']

const CODEX_TRUST_NOTICE =
  '  ⚠ ONE MANUAL STEP: Codex will not run these hooks until you trust them.\n' +
  '    Open Codex, run /hooks, and trust the PLUR entries. Until you do, they are\n' +
  '    skipped SILENTLY — no warning, no error, memory simply never loads.'

const SETTINGS_BACKUPS = 3

function hooksStatusFor(before: string, after: string, hadHooks: boolean): string {
  if (!hadHooks) return 'installed'
  return before === after ? 'already up to date' : 'upgraded'
}

function settingsRefusal(path: string, unreadable?: string): string {
  if (unreadable) return `skipped — ${path} cannot be read (${unreadable}). Fix it, then re-run \`plur init\``
  return `skipped — ${path} exists but is not a JSON object; writing would discard your other settings (permissions, hooks, servers). Fix it by hand, then re-run \`plur init\``
}

/**
 * Refusal for a hooks section whose shape breaks the harness contract; the
 * hooks step is skipped and the file is never written.
 */
function hooksShapeRefusal(path: string, problem: string, harness: string, rerun: string, flat = false): string {
  return `skipped — in ${path}, ${problem}; ${hooksShapeExpectation(problem, harness, flat)}. Fix it by hand, then re-run \`${rerun}\``
}

function hasPlurHooks(settings: Settings): boolean {
  return hasPlurNestedHooks(settings.hooks, isPlurHookSpec)
}

/** Idempotent: re-running init never duplicates PLUR's hooks. */
export function mergeHooks(settings: Settings, hooksMap: Record<string, HookEntry[]>): Settings {
  return { ...settings, hooks: mergeNestedHooks(settings.hooks, hooksMap, isPlurHookSpec) }
}

/** Replace atomically with backup; concurrent edits and hard links are refused. */
function writeSettings(path: string, settings: Settings, expected: string | null): void {
  mkdirSync(dirname(path), { recursive: true })
  if (writeWithBackup(path, JSON.stringify(settings, null, 2) + '\n', expected) !== null) {
    pruneBackups(realpathSync(path), SETTINGS_BACKUPS)
  }
}

/**
 * Install `hooksMap` into a Claude Code settings file. An unparseable file is
 * refused untouched and never overwritten.
 */
export function installClaudeHooks(
  path: string,
  hooksMap: Record<string, HookEntry[]>,
  root: string,
  also?: (settings: Settings) => void,
): { status: string; ok: boolean } {
  const { data, ok, raw, unreadable } = readJsonObjectForWrite(path)
  const loaded = data as Settings
  if (!ok) return { status: settingsRefusal(path, unreadable), ok: false }
  const shape = hooksShapeProblem(loaded.hooks)
  if (shape) return { status: hooksShapeRefusal(path, shape, 'Claude Code', 'plur init'), ok: false }
  const hadHooks = hasPlurHooks(loaded)
  const before = JSON.stringify(loaded)
  const hooksBefore = JSON.stringify(loaded.hooks ?? {})
  const merged = mergeHooks(loaded, hooksMap)
  const hooksAfter = JSON.stringify(merged.hooks ?? {})
  also?.(merged)
  let refused: string | null = null
  try {
    recordHookInstall('claude', root, hooksBefore !== hooksAfter, () => {
      if (JSON.stringify(merged) === before) return
      try { writeSettings(path, merged, raw) } catch (err) {
        if ((err as { code?: string }).code === 'PLUR_REFUSED') refused = (err as Error).message
        throw err
      }
    })
  } catch (err) {
    if (refused === null) throw err
    return { status: `skipped — ${path} was not changed (${refused})`, ok: false }
  }
  return { status: hooksStatusFor(hooksBefore, hooksAfter, hadHooks), ok: true }
}

/**
 * Re-running init in a folder whose `.claude/settings.json` still carries PLUR's hooks from an older install: user
 * settings carry them now, so they are taken out of the folder's file and each hook runs once. PLUR's hooks are the
 * one thing removed: the MCP entry, the user's own hooks and every other setting are never removed, and user settings
 * reached through another spelling are never treated as a repo file. The folder map is neither read nor written:
 * those hooks are not the user's answer for the folder. Returns the line for the report, or null when there is
 * nothing to move.
 */
export function migrateRepoHooks(userPath: string): string | null {
  const repoPath = join(process.cwd(), '.claude', 'settings.json')
  // The same file under another spelling (a symlinked tmp or home, e.g. /var and /private/var on macOS) is user settings.
  if (!existsSync(repoPath) || repoPath === userPath || canonicalize(repoPath) === canonicalize(userPath)) return null
  const { data, ok, raw, unreadable } = readJsonObjectForWrite(repoPath)
  if (unreadable) return `left ${repoPath} alone: it cannot be read (${unreadable}); PLUR's hooks may be in both files`
  if (!ok) return `left ${repoPath} alone: it is not a JSON object`
  const settings = data as Settings
  const shapeProblem = hooksShapeProblem(settings.hooks)
  if (shapeProblem) return `left ${repoPath} alone: ${shapeProblem}`
  if (!hasPlurHooks(settings)) return null

  const hooks = stripPlurNestedHooks(settings.hooks, isPlurHookSpec)
  const stripped: Settings = { ...settings, hooks }
  if (Object.keys(hooks).length === 0) delete stripped.hooks
  try {
    writeSettings(repoPath, stripped, raw)
  } catch (err: unknown) {
    return `FAILED (${(err as Error)?.message ?? 'unknown error'}) — PLUR's hooks are still in ${repoPath} as well as ` +
      'in user settings; fix it and re-run `plur init`'
  }
  return `moved PLUR's hooks from ${repoPath} to user settings (its MCP entry and other settings kept)`
}

export function shouldSetupClaude(args: string[]): boolean {
  if (args.includes('--no-claude')) return false
  if (['--claude', '--global', '--project'].some(f => args.includes(f))) return true
  return existsSync(join(homedir(), '.claude')) || existsSync(claudeCodeUserConfigPath()) || claudeVersionOutput() !== null
}

/**
 * Register the plur MCP server at user scope in `~/.claude.json` keeping every
 * other key; an unparseable file is refused untouched. An entry in a file Claude
 * Code does not read for servers, `~/.claude/settings.json` or `~/.claude/mcp.json`
 * (older versions wrote both), is moved here with its settings unless one exists
 * already, then removed after a backup.
 */
export function installClaudeCodeMcp(settingsPath: string): { ok: boolean; status: string } {
  const old = [settingsPath, join(dirname(settingsPath), 'mcp.json')].flatMap(path => {
    const raw = existsSync(path) ? readFileSync(path, 'utf8') : null
    const { config, ok } = readConfigForWrite(path)
    const servers = ok ? config.mcpServers : undefined
    const entry = servers && typeof servers === 'object' && !Array.isArray(servers) ? (servers as Record<string, unknown>).plur : undefined
    return entry === undefined ? [] : [{ path, raw, config, servers: servers as Record<string, unknown>, entry }]
  })

  const r = registerClaudeUserMcp({
    userPath: claudeCodeUserConfigPath(),
    entry: () => buildMcpServerEntry() as unknown as Record<string, unknown>,
    heal: (config) => healPlurMcpEntry(config),
    legacyEntry: old[0]?.entry,
    legacyPath: old[0]?.path,
  })
  let status = r.message
  // An old entry stays until the new one is in place.
  if (r.ok) for (const { path, raw, config, servers } of old) {
    const { plur: _moved, ...rest } = servers
    const next: Record<string, unknown> = { ...config, mcpServers: rest }
    if (Object.keys(rest).length === 0) delete next.mcpServers
    try {
      const backup = writeWithBackup(path, JSON.stringify(next, null, 2) + '\n', raw)
      status += `; removed the unused entry from ${path}${backup ? ` (backup: ${backup})` : ''}`
    } catch (err) {
      status += `; could not remove the unused entry from ${path} (${(err as Error).message}) — Claude Code ignores it, remove it by hand`
    }
  }
  return { ok: r.ok, status }
}

export function installDesktopMcp(args: string[]): string {
  if (args.includes('--no-desktop')) return 'skipped (--no-desktop)'
  const desktopPath = claudeDesktopConfigPath()
  const forceDesktop = args.includes('--desktop')
  if (!existsSync(desktopPath) && !forceDesktop) {
    return 'not installed (Claude Desktop not detected — pass --desktop to force)'
  }
  return installJsonMcpServer(desktopPath, { rerunCmd: 'plur init', includePathInStatus: true })
}

export function shouldSetupCursor(args: string[], cwd: string = process.cwd()): boolean {
  if (args.includes('--no-cursor')) return false
  if (args.includes('--cursor')) return true
  return existsSync(join(cwd, '.cursor'))
}

export function installCursor(cmd: string, root: string): string {
  const mcpPath = cursorProjectMcpConfigPath()
  const hooksPath = cursorProjectHooksConfigPath()
  const rulesPath = cursorRulesPath()

  const project = process.cwd()
  const linked = [mcpPath, hooksPath, rulesPath].map(p => unsafeComponentUnder(project, p)).find(Boolean)
  if (linked) {
    return `Cursor: skipped — ${linked} is a symlink or not a regular file/directory; ` +
      `PLUR does not write through links a project ships. Replace it with a real one, then re-run \`plur init --cursor\``
  }

  const mcpStatus = installJsonMcpServer(mcpPath, {
    rerunCmd: 'plur init --cursor',
    env: { PLUR_TOOL_PROFILE: 'cursor' },
    requiredEnv: { PLUR_TOOL_PROFILE: 'cursor' },
  })

  // Refuse a malformed hooks.json rather than coercing to empty and clobbering user entries.
  const hooksRead = readJsonObjectForWrite(hooksPath)
  const hooksShape = hooksRead.ok ? flatHooksShapeProblem(hooksRead.data.hooks) : null
  let hooksStatus: string
  if (!hooksRead.ok) {
    hooksStatus = `skipped — ${hooksPath} exists but is not a JSON object; fix it by hand, then re-run \`plur init --cursor\``
  } else if (hooksShape) {
    hooksStatus = hooksShapeRefusal(hooksPath, hooksShape, 'Cursor', 'plur init --cursor', true)
  } else {
    const hooksConfig = readCursorHooksConfig(hooksPath)
    const hadHooks = hasPlurCursorHooks(hooksConfig)
    const merged = mergeCursorHooks(hooksConfig, buildCursorHooks(cmd))
    const [before, after] = [JSON.stringify(hooksConfig), JSON.stringify(merged)]
    recordHookInstall('cursor', root, before !== after, () => { if (before !== after) writeCursorHooksConfig(hooksPath, merged) })
    hooksStatus = hooksStatusFor(before, after, hadHooks)
  }

  mkdirSync(dirname(rulesPath), { recursive: true })
  const existingRule = existsSync(rulesPath) ? readFileSync(rulesPath, 'utf8') : null
  let ruleStatus: string
  if (existingRule === null) {
    try {
      writeFileSync(rulesPath, CURSOR_RULE_CONTENT, { flag: 'wx' })
      ruleStatus = 'created'
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      ruleStatus = 'not written: it was created while PLUR was updating it — run again'
    }
  } else if (hasStandaloneMarker(existingRule, PLUR_INSTRUCTIONS_MARKER)) {
    ruleStatus = 'already present'
  } else if (isShippedText(existingRule, SHIPPED_CURSOR_RULES)) {
    const content = existingRule.includes('\r\n') ? CURSOR_RULE_CONTENT.replace(/\n/g, '\r\n') : CURSOR_RULE_CONTENT
    try {
      ruleStatus = `upgraded (backup: ${writeWithBackup(rulesPath, content, existingRule)})`
    } catch (err) {
      if ((err as { code?: string }).code !== 'PLUR_REFUSED') throw err
      ruleStatus = `not written: ${(err as Error).message}`
    }
  } else {
    ruleStatus = `kept as you edited it (backup: ${backupFile(rulesPath, { once: true })}); it lacks the newer instructions — ` +
      `delete it and re-run \`plur init --cursor\` to get them`
  }

  const gitignorePath = join(project, '.gitignore')
  const gitignoreLines = CURSOR_GITIGNORE_LINES
  let gitignoreStatus = `gitignored ${gitignoreLines.join(', ')}`
  // Never write through a .gitignore symlink the project ships.
  if (!unsafeComponentUnder(project, gitignorePath)) {
    const originalGitignoreContent = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : ''
    let gitignoreContent = originalGitignoreContent
    for (const line of gitignoreLines) {
      if (!gitignoreContent.includes(line)) {
        gitignoreContent = gitignoreContent.trimEnd() + `\n${line}\n`
      }
    }
    if (gitignoreContent !== originalGitignoreContent) {
      writeFileSync(gitignorePath, gitignoreContent)
    }
  } else {
    gitignoreStatus = `.gitignore not updated: ${gitignorePath} is a symlink or not a regular file`
  }

  return `Cursor: MCP ${mcpStatus} (${mcpPath}); ` +
    `hooks ${hooksStatus} (${hooksPath}); ` +
    `rule ${ruleStatus} (${rulesPath}); ` +
    gitignoreStatus
}

export function shouldSetupCodex(args: string[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (args.includes('--no-codex')) return false
  if (args.includes('--codex')) return true
  return existsSync(codexHome(env))
}

function runCodex(bin: CodexBinary | null, args: string[], opts: ExecFileSyncOptions): string {
  const spec = bin ? spawnResolved(bin.path, args) : { file: 'codex', args }
  return String(execFileSync(spec.file, spec.args, {
    ...opts, ...('windowsVerbatimArguments' in spec && spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  }))
}

function installCodexMcp(root: string, keepLaunch: boolean): string {
  const entry = buildMcpServerEntry()
  const bin = resolveCodexBinary()
  const used = bin ? `${bin.path}${bin.source === 'app' ? ', the Codex app\'s binary' : ''}` : 'codex'

  const updated = updateCodexRegistration({ root, version: CLI_VERSION, replacement: entry, keepLaunch })
  if (updated.status !== 'absent') return updated.message

  let listed = ''
  try {
    listed = runCodex(bin, ['mcp', 'list'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000,
    })
  } catch (err: unknown) {
    const code = (err as { code?: string }).code
    if (code === 'ENOENT') {
      return 'skipped — no `codex` on PATH and no Codex app binary under ' +
        `${join(codexHome(), 'packages', 'app-server-daemon', 'releases')}. Install Codex, then re-run \`plur init --codex\`, ` +
        `or add this to ${codexConfigTomlPath()} by hand:\n${codexTomlSnippet(entry)}`
    }
  }

  if (/(^|\s)plur(\s|$)/m.test(listed)) {
    return 'already registered outside the user config; preserved — run `plur doctor --codex` to verify the user registration'
  }

  try {
    const args = ['mcp', 'add', 'plur']
    if (entry.env) for (const [k, v] of Object.entries(entry.env)) args.push('--env', `${k}=${v}`)
    args.push('--', entry.command, ...entry.args)
    runCodex(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: 15_000 })
    const forwarding = updateCodexRegistration({ root, version: CLI_VERSION })
    return `registered via \`codex mcp add\` (${used})` + (forwarding.status === 'updated' ? '; token variable forwarding configured' : '')
  } catch (err: unknown) {
    const stderr = String((err as { stderr?: Buffer }).stderr ?? '').trim()
    return `FAILED (${stderr || (err as Error).message}) — add it by hand to ${codexConfigTomlPath()}:\n` +
      codexTomlSnippet(entry)
  }
}

export function installCodex(cmd: string, root: string, keepLaunch: boolean, project: boolean, env: NodeJS.ProcessEnv = process.env): string {
  const hooksPath = codexHooksConfigPath(env)
  const hooksRead = readJsonObjectForWrite(hooksPath)
  const shape = hooksRead.ok ? hooksShapeProblem(hooksRead.data.hooks) : null
  let hooksStatus: string
  let hooksWritten = false
  if (!hooksRead.ok) {
    hooksStatus = `skipped — ${hooksPath} exists but is not a JSON object; fix it by hand, then re-run \`plur init --codex\``
  } else if (shape) {
    hooksStatus = hooksShapeRefusal(hooksPath, shape, 'Codex', 'plur init --codex')
  } else {
    const existing = readCodexHooksConfig(hooksPath)
    const had = hasPlurCodexHooks(existing)
    const merged = mergeCodexHooks(existing, buildCodexHooks(cmd))
    const [before, after] = [JSON.stringify(existing), JSON.stringify(merged)]
    recordHookInstall('codex', root, before !== after, () => { if (before !== after) writeCodexHooksConfig(hooksPath, merged) })
    hooksStatus = hooksStatusFor(before, after, had)
    hooksWritten = true
  }

  const mcpStatus = installCodexMcp(root, keepLaunch)
  const agentsStatus = installAgentsMd(project, join(codexHome(env), 'AGENTS.md'))

  return [
    `Codex: hooks ${hooksStatus} (${hooksPath})`,
    `  MCP server: ${mcpStatus}`,
    `  AGENTS.md:  ${agentsStatus}`,
    ...(hooksWritten ? [CODEX_TRUST_NOTICE] : []),
  ].join('\n')
}

export function shouldSetupAntigravity(args: string[]): boolean {
  if (args.includes('--no-antigravity')) return false
  if (args.includes('--antigravity') || args.includes('--agy')) return true
  return existsSync(join(homedir(), '.gemini', 'antigravity-cli'))
}

export function installAntigravity(cmd: string, project: boolean): string {
  const hooksPath = agyHooksConfigPath()
  const hooksRead = readJsonObjectForWrite(hooksPath)
  let hooksStatus: string
  if (!hooksRead.ok) {
    hooksStatus = `skipped — ${hooksPath} exists but is not a JSON object; fix it by hand, then re-run \`plur init --antigravity\``
  } else {
    const existing = readAgyHooksConfig(hooksPath)
    const had = hasPlurAgyHooks(existing)
    const merged = mergeAgyHooks(existing, buildAgyHookSet(cmd))
    const [before, after] = [JSON.stringify(existing), JSON.stringify(merged)]
    if (before !== after) writeAgyHooksConfig(hooksPath, merged)
    hooksStatus = had ? hooksStatusFor(before, after, had) : `installed (hook set "${AGY_HOOK_SET_NAME}")`
  }

  const mcpPath = agyMcpConfigPath()
  const mcpStatus = installJsonMcpServer(mcpPath, { rerunCmd: 'plur init --antigravity' })
  const agentsStatus = installAgentsMd(project, null)

  return [
    `Antigravity: hooks ${hooksStatus} (${hooksPath})`,
    `  MCP server: ${mcpStatus} (${mcpPath})`,
    `  AGENTS.md:  ${agentsStatus}`,
    '  No trust step needed — agy runs configured hooks on first invocation. Restart agy to pick this up.',
  ].join('\n')
}

export function shouldSetupOpencode(args: string[]): boolean {
  if (args.includes('--no-opencode')) return false
  if (args.includes('--opencode')) return true
  return existsSync(opencodeConfigDir())
}

/**
 * Wire PLUR into OpenCode; refuses any config that cannot be safely parsed or
 * has an unexpected top-level/plugin/mcp shape.
 */
export function installOpencode(cliVersion: string, autoDetected: boolean, upgradePlugin = true): string {
  const configPath = opencodeConfigPath()
  const result = writeOpencodeConfig(configPath, cliVersion, { upgradePlugin })

  if (!result.ok) {
    return `Opencode: skipped — ${configPath} exists but PLUR could not safely write into it ` +
      '(invalid or ambiguous JSONC, or a ' +
      'valid JSON document whose top level, or existing `plugin`/`mcp` field, is not the ' +
      `expected shape); add the entries by hand, then re-run \`plur init --opencode\`:\n` +
      `    "plugin": ["@plur-ai/opencode"]\n` +
      `    "mcp": { "plur": { "type": "local", "command": ${JSON.stringify(opencodeMcpCommand(cliVersion))}, "enabled": true } }`
  }

  const status = result.created ? 'created' : result.changed ? 'updated' : 'already up to date'
  const pinNote = upgradePlugin ? '' : '; existing plugin pin kept (--keep-opencode-plugin)'
  const scope = autoDetected
    ? 'auto-detected; global, applies to every opencode project; pass --no-opencode to skip'
    : 'global, applies to every opencode project'
  return `Opencode: config ${status} (${configPath}) (${scope}${pinNote})${opencodeMcpNote(result)}`
}

export function shouldSetupVibe(args: string[]): boolean {
  if (args.includes('--no-vibe')) return false
  return args.includes('--vibe') || existsSync(vibeHome())
}

export function installVibe(cmd: string, project: boolean): string {
  return [
    `Vibe: hooks ${installVibeHooks(cmd)} (${vibeHooksPath()})`,
    `  MCP server: ${installVibeMcp()} (${vibeConfigPath()})`,
    `  AGENTS.md:  ${installAgentsMd(project, join(vibeHome(), 'AGENTS.md'))}`,
  ].join('\n')
}

export function shouldSetupCopilot(args: string[]): boolean {
  if (args.includes('--no-copilot') || args.includes('--no-vscode')) return false
  return args.includes('--copilot') || args.includes('--vscode') || copilotDetected()
}

export function installCopilot(cmd: string, project: boolean): string {
  const path = copilotHooksPath()
  const { data, ok } = readJsonObjectForWrite(path)
  const shape = ok ? flatHooksShapeProblem(data.hooks) : null
  let hooks: string
  if (!ok) hooks = `skipped — ${path} exists but is not a JSON object; fix it by hand, then re-run \`plur init --copilot\``
  else if (shape) hooks = hooksShapeRefusal(path, shape, 'Copilot CLI', 'plur init --copilot', true)
  else {
    const existing = readCursorHooksConfig(path)
    const merged = mergeCursorHooks(existing, buildCopilotHooks(cmd))
    const [before, after] = [JSON.stringify(existing), JSON.stringify(merged)]
    if (before !== after) writeCursorHooksConfig(path, merged)
    hooks = hooksStatusFor(before, after, hasPlurCursorHooks(existing))
  }
  const mcp = installJsonMcpServer(copilotMcpPath(), { rerunCmd: 'plur init --copilot', fields: { type: 'stdio', tools: ['*'] } })
  return [
    `Copilot (VS Code and Copilot CLI): hooks ${hooks} (${path})`,
    `  MCP server: ${mcp} (${copilotMcpPath()})`,
    `  Instructions: ${installAgentsMd(project, copilotInstructionsPath())}`,
    '  In VS Code, choose "Copilot" as the session target and start a new session; its Claude and Codex targets use `plur init --claude` / `--codex`.',
    '  Memory is recalled when a session starts; Copilot ignores what a prompt hook returns, so later recall goes through the MCP tools.',
  ].join('\n')
}
