import { existsSync, readFileSync, realpathSync } from 'fs'
import { copilotDetected } from '../../copilot-config.js'
import { vibeHome } from '../../lib/vibe-paths.js'
import { join, resolve } from 'path'
import { homedir, platform } from 'os'
import {
  embeddingLibrary,
  folderMapProblem,
  loadConfig,
  resolveBackendTier,
  suppressionProblem,
} from '@plur-ai/core'
import { readCodexEntry, configuredTokenVariables, codexMcpEnvironment, codexStorageRoot } from '../../codex-config.js'
import { CLI_VERSION } from '../../version.js'
import {
  buildMcpServerEntry,
  codexConfigTomlPath,
  cursorProjectMcpConfigPath,
  isOwnWin32CmdShimCommand,
  missingNodeEntryPaths,
  readConfig,
  readPlurMcpEntry,
} from '../../mcp-config.js'
import { type GlobalFlags } from '../../plur.js'
import { outputJson, outputText as writeText, shouldOutputJson } from '../../output.js'
import { plurRoot } from '../../lib/folder-gate.js'
import { doubleHookWarnings, execHookWarnings, type InstallWarning } from '../../lib/install-checks.js'
import { hookInstallInterrupted, readHookInstalls, readHookRuns } from '../../lib/hook-runs.js'
import { codexInstalled } from '../../lib/codex-binary.js'
import { toolCallRecording } from '../hook-observe.js'
import { repairCommandFor } from '../folders.js'
import {
  buildOpencodeReport,
  commandIsExecutableFile,
  hasStaleNpxHooks,
  hasStaleNpxMcp,
  hookHarnesses,
  inspectClaudeCodeMcp,
  inspectConfigs,
  isClaudeSettingsFile,
  staleEventHookTimeouts,
  validateShim,
  windowsHookFallbackEditors,
} from './checks-install.js'
import {
  checkExtensions,
  checkHeldBack,
  checkOutbox,
  checkPerSaveRecords,
  checkScopeStores,
  checkServers,
  countStaleContentHashes,
  findHeldServerClaims,
  findIgnoredDuplicateStores,
  findLegacyScopeEntries,
  findSkippedProjectStores,
  findStoreProblems,
  findTokenEnv,
  readInvalidConfigKeys,
  readPinOverflow,
  readRawStores,
  packChecksPass,
  readUnregisteredPacks,
  readUpkeep,
} from './checks-store.js'
import { checkEmbedder, embedderWithVcRuntime, mcpHandshake } from './probes.js'
import { printText } from './format.js'
import { parseFlags, type FlagSpec } from '../../lib/parse-flags.js'
import type { ClaudeCodeMcpReport, ConfigFileReport, DoctorReport } from './types.js'

export const FLAG_SPEC = {
  codex: { flag: '--codex', kind: 'boolean' },
  noHandshake: { flag: '--no-handshake', kind: 'boolean' },
} as const satisfies FlagSpec

/**
 * Top-level report assembly, Codex-specific diagnostic, and CLI entry point
 * for `plur doctor`.
 */

/**
 * The overall verdict: `ok` only when every static check passed, the memory
 * connection answered, and every per-scope remote store answered an
 * authenticated read; an unchecked connection or unreachable store makes it
 * `unverified`; any failed check makes it `fail`.
 */
export function overallResult(r: {
  staticChecksPass: boolean
  skipHandshake: boolean
  handshakeOk: boolean
  remoteStores: NonNullable<DoctorReport['remoteStores']>
}): DoctorReport['overall'] {
  if (!r.staticChecksPass || r.remoteStores.some(s => s.result === 'fail')) return 'fail'
  if (r.skipHandshake) return 'unverified'
  if (!r.handshakeOk) return 'fail'
  return r.remoteStores.every(s => s.result === 'ok') ? 'ok' : 'unverified'
}

function inspectHarnessWiring(configs: ConfigFileReport[]) {
  const staleNpxHooks = configs.some((c) => c.exists && hasStaleNpxHooks(readConfig(c.path)))
  const staleEventTimeouts: NonNullable<DoctorReport['staleEventTimeouts']> = []
  for (const c of configs) {
    if (!c.exists) continue
    for (const s of staleEventHookTimeouts(readConfig(c.path))) {
      staleEventTimeouts.push({ path: c.path, event: s.event, timeout: s.timeout })
    }
  }
  const staleNpxMcp = configs.some((c) => c.exists && hasStaleNpxMcp(readConfig(c.path)))

  const brokenNodeMcp: DoctorReport['brokenNodeMcp'] = []
  const seenConfigs = new Set<string>()
  for (const c of configs) {
    if (!c.exists || !c.hasPlurMcp) continue
    let real = c.path
    try { real = realpathSync(c.path) } catch { /* keep path */ }
    if (seenConfigs.has(real)) continue
    seenConfigs.add(real)
    const entry = readPlurMcpEntry(readConfig(c.path))
    const missing = entry ? missingNodeEntryPaths(entry) : []
    if (missing.length > 0) brokenNodeMcp.push({ label: c.label, path: c.path, missing })
  }

  const cursorMcpConfig = configs.find((c) => c.label === 'Cursor (.cursor/mcp.json)')
  const cursorHooksConfigReport = configs.find((c) => c.label === 'Cursor (.cursor/hooks.json)')
  const cursorProjectDetected = existsSync(join(process.cwd(), '.cursor'))
  let cursorEntryEnvCorrect = false
  let cursorEntryCommandExists = true
  if (cursorMcpConfig?.exists) {
    const parsed = readConfig(cursorProjectMcpConfigPath())
    const servers = (parsed.mcpServers ?? {}) as Record<string, { command?: string; env?: Record<string, string> }>
    const plurEntry = servers.plur
    cursorEntryEnvCorrect = plurEntry?.env?.PLUR_TOOL_PROFILE === 'cursor'
    if (plurEntry?.command && (plurEntry.command.startsWith('/') || /^[A-Za-z]:\\/.test(plurEntry.command))) {
      cursorEntryCommandExists = commandIsExecutableFile(plurEntry.command)
    }
  }
  const cursorWired = Boolean(
    cursorMcpConfig?.exists && cursorMcpConfig.hasPlurMcp && cursorEntryEnvCorrect && cursorEntryCommandExists &&
    cursorHooksConfigReport?.exists && cursorHooksConfigReport.hasPlurHooks,
  )

  const codexDetected = codexInstalled()
  const codexHooksReport = configs.find((c) => c.label === 'Codex (~/.codex/hooks.json)')
  const codexTomlReport = configs.find((c) => c.label === 'Codex (~/.codex/config.toml)')
  let codexCmdShimMcp = false
  if (codexTomlReport?.exists && codexTomlReport.hasPlurMcp) {
    try {
      const entry = readCodexEntry(readFileSync(codexTomlReport.path, 'utf8'))
      codexCmdShimMcp = typeof entry?.command === 'string' && isOwnWin32CmdShimCommand(entry.command)
    } catch { /* unreadable */ }
  }
  const codexWired = Boolean(
    codexHooksReport?.exists && codexHooksReport.hasPlurHooks &&
    codexTomlReport?.exists && codexTomlReport.hasPlurMcp && !codexCmdShimMcp,
  )

  const windowsHookFallback = platform() === 'win32' ? windowsHookFallbackEditors(configs) : []
  const userSettings = join(homedir(), '.claude', 'settings.json'), projectSettings = join(process.cwd(), '.claude', 'settings.json')
  const installWarnings: InstallWarning[] = [
    ...execHookWarnings([userSettings, projectSettings]),
    ...doubleHookWarnings(userSettings, projectSettings),
    ...(windowsHookFallback.includes('Antigravity') ? [{
      result: 'warn' as const, check: 'antigravity-hooks' as const, broken: true,
      detail: 'Antigravity\'s hooks will not run: the PLUR hook path needs quotes, and cmd /C takes none',
      fix: 'enable 8.3 names on the volume (`fsutil 8dot3name set`), then run `plur init`',
    }] : []),
  ]
  try { buildMcpServerEntry() } catch (err) {
    installWarnings.push({
      result: 'warn', check: 'mcp-entry', broken: false,
      detail: (err as Error).message,
      fix: 'reinstall PLUR (`npm install -g @plur-ai/plur`), then run `plur init`',
    })
  }

  const agyDetected = existsSync(join(homedir(), '.gemini', 'antigravity-cli'))
  const agyHooksReport = configs.find((c) => c.label === 'Antigravity (~/.gemini/config/hooks.json)')
  const agyMcpReport = configs.find((c) => c.label === 'Antigravity (~/.gemini/config/mcp_config.json)')
  const agyWired = Boolean(agyHooksReport?.exists && agyHooksReport.hasPlurHooks && agyMcpReport?.exists && agyMcpReport.hasPlurMcp)
  const bothWired = (tool: string) => {
    const files = configs.filter(c => c.label.startsWith(`${tool} (`))
    return files.some(c => c.hasPlurHooks) && files.some(c => c.hasPlurMcp)
  }

  return {
    staleNpxHooks, staleEventTimeouts, staleNpxMcp, brokenNodeMcp,
    cursorHooksConfigReport, cursorProjectDetected, cursorWired,
    codexDetected, codexHooksReport, codexCmdShimMcp, codexWired,
    windowsHookFallback, installWarnings, agyDetected, agyWired,
    vibeDetected: existsSync(vibeHome()), vibeWired: bothWired('Vibe'),
    copilotDetected: copilotDetected(), copilotWired: bothWired('Copilot CLI'),
  }
}

function inspectHookTrust(
  root: string,
  configs: ConfigFileReport[],
  claudeCodeHooks: boolean,
  claudeCodeMcp: ClaudeCodeMcpReport,
  codexHooksReport: ConfigFileReport | undefined,
  cursorHooksConfigReport: ConfigFileReport | undefined,
): NonNullable<DoctorReport['hookTrust']> {
  const installs = readHookInstalls(root)
  const runs = readHookRuns(root)
  const hookTrust: NonNullable<DoctorReport['hookTrust']> = []
  for (const [tool, label, wired] of [
    ['claude', 'Claude Code', claudeCodeHooks && claudeCodeMcp.registered],
    ['codex', 'Codex', !!codexHooksReport?.hasPlurHooks && configs.some(c => c.label.startsWith('Codex') && c.hasPlurMcp)],
    ['cursor', 'Cursor', !!cursorHooksConfigReport?.hasPlurHooks && configs.some(c => c.label.startsWith('Cursor') && c.hasPlurMcp)],
  ] as const) {
    if (!wired) continue
    const installed = Date.parse(installs[tool] ?? '')
    const ran = Date.parse(runs[tool] ?? '')
    const interrupted = hookInstallInterrupted(tool, root)
    const ok = !interrupted && Number.isFinite(ran) && ran <= Date.now() && (!Number.isFinite(installed) || ran > installed)
    const first = Number.isFinite(installed) ? '' : 'run `plur init`, then '
    hookTrust.push({
      tool, label, ok,
      detail: ok ? `hooks ran ${runs[tool]}` : interrupted ? 'the last installation did not finish' : 'hooks have not run yet after installation',
      ...(!ok ? { fix: first + (tool === 'codex' ? 'run /hooks and trust PLUR, then start a new session in Codex' : `start a new session in ${label}`) } : {}),
    })
  }
  return hookTrust
}

function inspectFolderMap(root: string, flags: GlobalFlags): NonNullable<DoctorReport['folderMap']> | null {
  try {
    const p = folderMapProblem(root)
    if (!p) return null
    return {
      file: p.file, problem: p.problem,
      ...(p.line !== undefined ? { line: p.line } : {}),
      ...(p.column !== undefined ? { column: p.column } : {}),
      fixable: p.fixable,
      ...(p.fixable ? { repair: repairCommandFor(flags) } : {}),
      ...(p.repair_summary ? { repair_summary: p.repair_summary } : {}),
    }
  } catch { /* doctor never fails on its own probe */ }
  return null
}

function inspectPgliteState(root: string) {
  const pgliteSelected = resolveBackendTier({
    env: process.env.PLUR_BACKEND,
    config: loadConfig(join(root, 'config.yaml')).backend,
    engramCount: 0,
    postgresConfigured: false,
  }).tier === 'pglite'
  const pgliteGemmaReembedNeeded = pgliteSelected && process.env.PLUR_EMBEDDER === 'embedding-gemma'
  const orphanPglitePath = join(root, 'store.pglite')
  const pgliteOrphan = existsSync(orphanPglitePath) && !pgliteSelected ? { path: orphanPglitePath } : null
  return { pgliteGemmaReembedNeeded, pgliteOrphan }
}

export async function buildReport(skipHandshake: boolean, flags: GlobalFlags): Promise<DoctorReport> {
  const configs = inspectConfigs()
  const hooksInstalled = configs.some((c) => c.hasPlurHooks)
  const claudeCodeMcp = inspectClaudeCodeMcp()
  const mcpRegistered = claudeCodeMcp.registered || configs.some((c) => c.hasPlurMcp && !isClaudeSettingsFile(c.path))
  const claudeCodeHooks = hookHarnesses(configs).includes('Claude Code')
  const datacoreCollision = configs.some((c) => c.hasDatacoreMcp)
  const wiring = inspectHarnessWiring(configs)
  const hookShim = validateShim('hook')
  const mcpShim = validateShim('mcp')

  const handshakePromise = skipHandshake
    ? Promise.resolve({ ok: false, skipped: true, error: 'skipped (--no-handshake)' })
    : mcpHandshake()
  const [handshake, embedder, opencode] = await Promise.all([
    handshakePromise,
    checkEmbedder(flags),
    buildOpencodeReport(skipHandshake),
  ])
  const cursorHandshake = (handshake.ok && wiring.cursorProjectDetected)
    ? await mcpHandshake(20000, { PLUR_TOOL_PROFILE: 'cursor' })
    : null

  const outbox = await checkOutbox(flags)
  const extensions = checkExtensions(flags)
  const perSaveRecords = checkPerSaveRecords(flags)
  const rawStores = readRawStores(flags)
  const [serverStores, remoteStores, heldBack] = await Promise.all([
    checkServers(flags),
    checkScopeStores(flags, rawStores, skipHandshake),
    checkHeldBack(flags, skipHandshake),
  ])

  const root = plurRoot(flags)
  const hookTrust = inspectHookTrust(root, configs, claudeCodeHooks, claudeCodeMcp, wiring.codexHooksReport, wiring.cursorHooksConfigReport)
  const folderMap = inspectFolderMap(root, flags)
  const suppressions = suppressionProblem(root)
  const { unset: tokenEnvUnset, found: tokenEnvFound } = findTokenEnv(flags)
  const upkeep = readUpkeep(flags)
  const packState = readUnregisteredPacks(flags)

  // Every check except the live handshake; a connection not checked is never ok.
  const staticChecksPass =
    (upkeep?.schema.ok ?? true) &&
    folderMap === null && suppressions === null && packChecksPass(packState) &&
    serverStores.every(s => s.ok) && hookTrust.every(h => h.ok) &&
    hooksInstalled && mcpRegistered && !wiring.installWarnings.some(w => w.broken) &&
    (!claudeCodeHooks || claudeCodeMcp.registered) &&
    wiring.brokenNodeMcp.length === 0 &&
    (!wiring.cursorProjectDetected || wiring.cursorWired) &&
    (outbox?.ok ?? true) &&
    !heldBack.quarantined && !heldBack.scopesMissingCovers &&
    tokenEnvUnset.length === 0 &&
    remoteStores.every(r => r.result !== 'fail')

  const overall = overallResult({ staticChecksPass, skipHandshake, handshakeOk: handshake.ok, remoteStores })
  const versionSplit = handshake.ok && 'serverVersion' in handshake && handshake.serverVersion && handshake.serverVersion !== CLI_VERSION
    ? { cli: CLI_VERSION, mcp: handshake.serverVersion }
    : null

  const { pgliteGemmaReembedNeeded, pgliteOrphan } = inspectPgliteState(root)
  const staleContentHashes = countStaleContentHashes(flags)
  const { pinOverflow, error: pinOverflowError } = await readPinOverflow(flags)
  const ignoredDuplicateStores = findIgnoredDuplicateStores(flags)
  const legacyScopeEntries = findLegacyScopeEntries(flags)
  const storeProblems = findStoreProblems(rawStores, { legacy: legacyScopeEntries, primaryPath: join(root, 'engrams.yaml') })
  const { keys: invalidConfigKeys, error: invalidConfigKeysError } = readInvalidConfigKeys(flags)
  const skippedProjectStores = findSkippedProjectStores(flags)

  return {
    configs, hooksInstalled, mcpRegistered, claudeCodeMcp, datacoreCollision,
    staleNpxHooks: wiring.staleNpxHooks,
    ...(wiring.staleEventTimeouts.length ? { staleEventTimeouts: wiring.staleEventTimeouts } : {}),
    staleNpxMcp: wiring.staleNpxMcp, brokenNodeMcp: wiring.brokenNodeMcp,
    legacyScopeEntries, heldServerClaims: findHeldServerClaims(flags), storeProblems,
    versionSplit, remoteStores, ...heldBack,
    hookShim, mcpShim, handshake, cursorHandshake,
    embedder: embedderWithVcRuntime(embedder, { platform: process.platform, env: process.env }),
    cursorProjectDetected: wiring.cursorProjectDetected, cursorWired: wiring.cursorWired,
    codexDetected: wiring.codexDetected, codexWired: wiring.codexWired, codexCmdShimMcp: wiring.codexCmdShimMcp,
    windowsHookFallback: wiring.windowsHookFallback, agyDetected: wiring.agyDetected, agyWired: wiring.agyWired,
    vibeDetected: wiring.vibeDetected, vibeWired: wiring.vibeWired, copilotDetected: wiring.copilotDetected, copilotWired: wiring.copilotWired,
    pgliteGemmaReembedNeeded, staleContentHashes, pinOverflow,
    ...(pinOverflowError ? { pinOverflowError } : {}),
    pgliteOrphan, ignoredDuplicateStores, invalidConfigKeys,
    ...(invalidConfigKeysError ? { invalidConfigKeysError } : {}),
    skippedProjectStores, tokenEnvUnset, tokenEnvFound, opencode, outbox,
    ...(extensions ? { extensions } : {}),
    ...(perSaveRecords ? { perSaveRecords } : {}),
    toolCallRecording: toolCallRecording(flags) ? 'on' : 'off',
    folderMap, suppressionProblem: suppressions, overall, serverStores, hookTrust,
    installWarnings: wiring.installWarnings, embeddingLibrary: embeddingLibrary(),
    ...(upkeep ? { upkeep } : {}),
    ...(packState.dirs.length > 0 ? { unregisteredPacks: packState.dirs } : {}),
    ...(packState.registry_error ? { packRegistryError: packState.registry_error } : {}),
  }
}

/** Explicit Codex check: never substitute another editor or a recommended entry. */
async function codexReport(skipHandshake: boolean) {
  const path = codexConfigTomlPath()
  const report = {
    target: 'codex', configPath: path, cliVersion: CLI_VERSION,
    verificationScope: 'User config, local stdio, and this process environment. Project/profile overrides, desktop environment, hook trust and end-to-end remote writes require verification in the actual Codex session.',
    registered: false, enabled: true, storageRoot: null as string | null,
    tokenVariables: [] as Array<{ name: string; available: boolean; fix?: string }>,
    handshake: { ok: false, skipped: skipHandshake } as { ok: boolean; skipped: boolean; serverVersion?: string; toolCount?: number; error?: string },
    versionMatches: null as boolean | null,
    problems: [] as string[], overall: 'fail' as 'ok' | 'fail' | 'unverified',
  }
  try {
    const entry = existsSync(path) ? readCodexEntry(readFileSync(path, 'utf8')) : null
    if (!entry) { report.problems.push('Codex has no user PLUR MCP registration. Run `plur init --codex`.'); return report }
    report.registered = true
    if (entry.url) { report.problems.push('HTTP MCP registration preserved; this diagnostic checks local stdio only. Verify this server in Codex.'); return report }
    report.enabled = entry.enabled !== false
    if (!report.enabled) { report.problems.push('Codex PLUR MCP is explicitly disabled.'); return report }
    const env = codexMcpEnvironment(entry)
    const envValue = (name: string) => process.platform === 'win32'
      ? Object.entries(env).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1] : env[name]
    const inheritedRoot = envValue('PLUR_PATH')
      ? resolve(entry.cwd ?? process.cwd(), envValue('PLUR_PATH')!)
      : join(envValue(process.platform === 'win32' ? 'USERPROFILE' : 'HOME') || homedir(), '.plur')
    report.storageRoot = codexStorageRoot(entry, inheritedRoot)
    for (const name of configuredTokenVariables(report.storageRoot)) {
      const available = !!envValue(name)?.trim()
      const forwarded = Object.hasOwn(entry.env ?? {}, name) || (entry.env_vars ?? []).some(v => (typeof v === 'string' ? v : v.name) === name)
      report.tokenVariables.push({
        name, available,
        ...(!available ? {
          fix: forwarded
            ? `Set ${name} in the environment that launches Codex, then restart Codex. A terminal variable does not establish desktop availability.`
            : `Run plur init --codex to add ${name} to env_vars, then restart Codex.`,
        } : {}),
      })
    }
    if (report.tokenVariables.some(v => !v.available)) report.problems.push('Remote token variables are unavailable to the configured Codex subprocess; writes may remain queued.')
    if (!skipHandshake) {
      const result = await mcpHandshake(20000, undefined, { entry, source: `Codex user config (${path})`, env, cwd: entry.cwd })
      report.handshake = {
        ok: result.ok, skipped: false, serverVersion: result.serverVersion, toolCount: result.toolCount,
        ...(!result.ok ? { error: 'Configured Codex MCP failed initialize/tools/list. Check its command, paths and environment.' } : {}),
      }
      report.versionMatches = result.ok && result.serverVersion === CLI_VERSION
      if (!result.ok) report.problems.push(report.handshake.error!)
      else if (!report.versionMatches) report.problems.push(`Codex MCP version ${result.serverVersion ?? 'unknown'} differs from CLI ${CLI_VERSION}. Run plur init --codex and restart Codex; check deliberate newer/custom pins manually.`)
    }
    report.overall = report.problems.length ? 'fail' : skipHandshake ? 'unverified' : 'ok'
  } catch {
    report.problems.push('Codex configuration or storage could not be read safely. Check config.toml and PLUR config.yaml; nothing was changed.')
  }
  return report
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  const skipHandshake = parsed.values.noHandshake
  if (parsed.values.codex) {
    const report = await codexReport(skipHandshake)
    if (shouldOutputJson(flags)) outputJson(report)
    else {
      writeText(`Codex MCP: ${report.overall} (${report.configPath})`)
      writeText(`CLI ${report.cliVersion}; MCP ${report.handshake.serverVersion ?? 'not verified'}`)
      for (const problem of report.problems) writeText(problem)
      for (const variable of report.tokenVariables) if (variable.fix) writeText(variable.fix)
      writeText(report.verificationScope)
    }
    process.exit(report.overall === 'ok' ? 0 : 1)
  }
  const report = await buildReport(skipHandshake, flags)

  if (shouldOutputJson(flags)) {
    outputJson(report)
  } else {
    printText(report, flags)
  }

  process.exit(report.overall === 'ok' ? 0 : 1)
}
