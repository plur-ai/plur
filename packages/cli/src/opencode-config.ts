import { existsSync, lstatSync, readFileSync, realpathSync } from 'fs'
import { isAbsolute, join } from 'path'
import { homedir, platform } from 'os'
import { atomicWrite, credentialFileMode, olderOrEqual, parseSemver } from '@plur-ai/core'
import { buildMcpServerEntry, classifyMcpLaunch, findMcpJsEntry, findMcpShim, isOwnWin32NodeEntry, isPathResolvedCommand, missingNodeEntryPaths, sameWin32Path } from './lib/mcp-launch.js'
import { parseJsonc } from './lib/jsonc.js'
import { applyEdits, modify, parseTree, type Node as JsonNode, type JSONPath, type ParseError } from 'jsonc-parser'
import opencodePackage from '../../opencode/package.json'

/**
 * OpenCode's global JSON/JSONC config carries both the plugin and MCP entry.
 * Existing files are edited by token offset: comments, whitespace, other
 * plugins and user options survive. Only older exact plugin pins and PLUR's
 * own previous launch command are upgraded; remote/custom MCP entries stay.
 */

export interface WriteOpencodeConfigResult {
  created: boolean
  changed: boolean
  /** Invalid/ambiguous JSONC or incompatible field shapes are refused unchanged. */
  ok: boolean
  /** Existing remote/custom entries and their fields are never replaced. */
  mcpPlurPreserved: boolean
  /** PLUR's old npx command migrated to the installed package or Windows fallback. */
  mcpPlurUpgraded: boolean
  /**
   * PLUR's own npx entry, pinned older than this CLI, moved to this CLI's pin
   * because no installed MCP server was found to launch instead.
   */
  mcpPlurRepinned?: { from: string; to: string }
  /** A stale owned Windows node command was repaired. */
  mcpPlurRepaired: boolean
  /** True when the entry now in the file launches an installed binary, not npx. */
  mcpPlurLocal: boolean
  mcpPlurCommand?: string[]
}

/** True for a plain JSON object (not null or an array). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Resolve opencode's config dir (`OPENCODE_CONFIG_DIR` -> `XDG_CONFIG_HOME/opencode` -> `~/.config/opencode`) so custom dirs are never missed. */
export function opencodeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OPENCODE_CONFIG_DIR) return env.OPENCODE_CONFIG_DIR
  const xdgConfig = env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return join(xdgConfig, 'opencode')
}

/** Target `opencode.jsonc` when only it exists (never creating a competing `opencode.json`), else `opencode.json`. */
export function opencodeConfigPath(): string {
  const dir = opencodeConfigDir()
  const jsonPath = join(dir, 'opencode.json')
  const jsoncPath = join(dir, 'opencode.jsonc')
  if (!existsSync(jsonPath) && existsSync(jsoncPath)) return jsoncPath
  return jsonPath
}

/** Plugin package name shared by `plur init` and `plur doctor` (never duplicated). */
export const PLUR_OPENCODE_PLUGIN = '@plur-ai/opencode'
const PLUGIN = PLUR_OPENCODE_PLUGIN
export const CURRENT_OPENCODE_PLUGIN_VERSION = opencodePackage.version

/** Tags, ranges and unpinned entries remain the user's choice. */
function upgradePluginSpec(spec: unknown): unknown {
  if (typeof spec !== 'string' || !spec.startsWith(PLUGIN + '@')) return spec
  const old = spec.slice(PLUGIN.length + 1)
  if (!parseSemver(old) || !parseSemver(CURRENT_OPENCODE_PLUGIN_VERSION)) return spec
  return olderOrEqual(old, CURRENT_OPENCODE_PLUGIN_VERSION) && !olderOrEqual(CURRENT_OPENCODE_PLUGIN_VERSION, old)
    ? `${PLUGIN}@${CURRENT_OPENCODE_PLUGIN_VERSION}`
    : spec
}

/** True when `text` parses cleanly as JSONC with no duplicate keys (offset edits would be ambiguous otherwise). */
export function unambiguousJsonc(text: string): boolean {
  const errors: ParseError[] = []
  const tree = parseTree(text, errors, { allowTrailingComma: true })
  const unique = (node: JsonNode): boolean => {
    if (node.type === 'object') {
      const keys = node.children?.map(property => property.children![0].value) ?? []
      if (new Set(keys).size !== keys.length) return false
    }
    return (node.children ?? []).every(unique)
  }
  return !!tree && errors.length === 0 && unique(tree)
}

/** True if `entry` names `@plur-ai/opencode` (bare, pinned, or tuple) so init never shadows a user entry. */
export function isPlurOpencodePluginEntry(entry: unknown): boolean {
  const spec = pluginSpec(entry)
  if (typeof spec !== 'string') return false
  const at = spec.indexOf('@', 1)
  return (at === -1 ? spec : spec.slice(0, at)) === PLUGIN
}

function pluginSpec(entry: unknown): unknown {
  return Array.isArray(entry) ? entry[0] : isPlainObject(entry) ? entry.package : entry
}

function validContainers(cfg: Record<string, unknown>): boolean {
  for (const key of ['plugin', 'plugins']) {
    if (cfg[key] != null && !Array.isArray(cfg[key])) return false
  }
  if (cfg.mcp != null && !isPlainObject(cfg.mcp)) return false
  if (isPlainObject(cfg.mcp) && cfg.mcp.servers != null && !isPlainObject(cfg.mcp.servers)) return false
  return true
}

function pluginEntries(cfg: Record<string, unknown>): unknown[] {
  return [...(Array.isArray(cfg.plugin) ? cfg.plugin : []), ...(Array.isArray(cfg.plugins) ? cfg.plugins : [])]
}

/** V2 removal directives are ordered. Preserve an explicit disabled choice. */
function pluginIntent(entries: unknown[]): { declared: boolean; disabled: boolean } {
  let declared = false, disabled = false
  for (const entry of entries) {
    if (isPlurOpencodePluginEntry(entry)) { declared = true; disabled = false; continue }
    if (typeof entry !== 'string' || !entry.startsWith('-')) continue
    const pattern = entry.slice(1).split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')
    const match = new RegExp('^' + pattern + '$')
    if (match.test('plur') || match.test(PLUGIN)) { declared = false; disabled = true }
  }
  return { declared, disabled }
}

function mcpLocation(cfg: Record<string, unknown>): { map: Record<string, unknown>; path: string[]; native: boolean } {
  const mcp = isPlainObject(cfg.mcp) ? cfg.mcp : {}
  const servers = isPlainObject(mcp.servers) ? mcp.servers : undefined
  // Native declarations win, but an existing legacy declaration must not be
  // shadowed just because unrelated native servers also exist.
  if (servers && (servers.plur != null || mcp.plur == null)) return { map: servers, path: ['mcp', 'servers'], native: true }
  return { map: mcp, path: ['mcp'], native: false }
}

/** Read-only snapshot of PLUR declarations in an opencode config file (reading never modifies the file). */
export interface OpencodeConfigSnapshot {
  /** Whether `configPath` exists on disk at all. */
  exists: boolean
  /** False when the file exists but is invalid JSONC or has invalid `plugin`/`mcp` shapes. */
  ok: boolean
  /** `plugin` contains `PLUR_OPENCODE_PLUGIN` (false when `ok` is false). */
  pluginDeclared: boolean
  pluginDisabled?: boolean
  /** Older exact pin and target upgrade version; tags/newer pins omitted. */
  pluginUpgrade?: { from: string; to: string }
  /** `mcp.plur` is present (false when `ok` is false). */
  mcpPlurDeclared: boolean
  mcpPlurDisabled?: boolean
  /** Missing paths in PLUR's Windows node-form `mcp.plur` entry (`missingNodeEntryPaths`). */
  mcpPlurMissingPaths: string[]
}

/** Read PLUR declarations from `configPath`; pure — never writes and never throws. */
export function readOpencodeConfig(configPath: string): OpencodeConfigSnapshot {
  if (!existsSync(configPath)) {
    return { exists: false, ok: true, pluginDeclared: false, mcpPlurDeclared: false, mcpPlurMissingPaths: [] }
  }

  let parsed: unknown
  try {
    // Read JSONC using the same syntax accepted by the writer.
    parsed = parseJsonc(readFileSync(configPath, 'utf8'))
  } catch {
    return { exists: true, ok: false, pluginDeclared: false, mcpPlurDeclared: false, mcpPlurMissingPaths: [] }
  }
  if (!isPlainObject(parsed)) {
    return { exists: true, ok: false, pluginDeclared: false, mcpPlurDeclared: false, mcpPlurMissingPaths: [] }
  }
  if (!validContainers(parsed)) {
    return { exists: true, ok: false, pluginDeclared: false, mcpPlurDeclared: false, mcpPlurMissingPaths: [] }
  }
  const entries = pluginEntries(parsed)
  const intent = pluginIntent(entries)
  const pluginDeclared = intent.declared
  const { map } = mcpLocation(parsed)
  const mcpPlurDeclared = map.plur != null
  let mcpPlurMissingPaths: string[] = []
  const entry = mcpPlurDeclared ? map.plur : null
  if (isPlainObject(entry) && entry.type === 'local' && Array.isArray(entry.command) && entry.command.length === 2 &&
      typeof entry.command[0] === 'string' && typeof entry.command[1] === 'string') {
    mcpPlurMissingPaths = missingNodeEntryPaths({ command: entry.command[0], args: [entry.command[1]] })
  }
  const oldSpec = entries.map(pluginSpec).find(spec => upgradePluginSpec(spec) !== spec)
  return { exists: true, ok: true, pluginDeclared, mcpPlurDeclared, mcpPlurMissingPaths,
    ...(intent.disabled ? { pluginDisabled: true } : {}),
    ...(isPlainObject(entry) && (entry.disabled === true || entry.enabled === false) ? { mcpPlurDisabled: true } : {}),
    ...(typeof oldSpec === 'string' ? { pluginUpgrade: { from: oldSpec, to: upgradePluginSpec(oldSpec) as string } } : {}),
  }
}

/** Resolve `mcp.plur.command` and whether it launches an installed local binary (js entry -> shim -> npx fallback). */
export function opencodeMcpLaunch(cliVersion: string): { command: string[]; local: boolean } {
  const jsEntry = findMcpJsEntry()
  if (jsEntry) return { command: [process.execPath, jsEntry], local: true }
  if (platform() !== 'win32') {
    const shim = findMcpShim()
    if (shim) return { command: [shim], local: true }
  }
  if (platform() === 'win32') {
    const entry = buildMcpServerEntry()
    return { command: [entry.command, ...(entry.args ?? [])], local: false }
  }
  return { command: ['npx', '-y', `@plur-ai/mcp@${cliVersion}`], local: false }
}

/** Wrapper returning `opencodeMcpLaunch(cliVersion).command`. */
export function opencodeMcpCommand(cliVersion: string): string[] {
  return opencodeMcpLaunch(cliVersion).command
}

/** True only for PLUR's exact legacy pinned `npx` entry (`['npx', '-y', '@plur-ai/mcp@<ver>']`); user entries are never touched. */
function isOwnLegacyNpxEntry(entry: unknown, cliVersion: string): entry is Record<string, unknown> {
  if (!isPlainObject(entry) || entry.type !== 'local') return false
  const cmd = entry.command
  if (!Array.isArray(cmd) || cmd.length !== 3 || cmd.some(a => typeof a !== 'string')) return false
  const classified = classifyMcpLaunch({ command: cmd[0], args: cmd.slice(1) }, cliVersion)
  return classified.kind === 'npx' && classified.shape === 'npx-dash-y'
    && classified.relation !== 'latest' && !classified.pin.includes('+')
}

/** The entry's argv is exactly `expected`. */
function sameCommand(cmd: unknown, expected: string[]): boolean {
  return Array.isArray(cmd) && cmd.length === expected.length && cmd.every((c, i) => c === expected[i])
}

/** Replacement command for a stale PLUR node-form `mcp.plur` entry, or null (never replaces working or PATH-resolved entries). */
function staleOwnNodeCommand(entry: unknown, cliVersion: string): string[] | null {
  if (!isPlainObject(entry) || entry.type !== 'local') return null
  const cmd = entry.command
  if (!Array.isArray(cmd) || cmd.length !== 2 || typeof cmd[0] !== 'string' || typeof cmd[1] !== 'string') return null
  const asEntry = { command: cmd[0], args: [cmd[1]] }
  const classified = classifyMcpLaunch(asEntry, cliVersion)
  if (classified.kind !== 'node-entry') return null
  if (platform() !== 'win32') {
    const gone = /\/node$/.test(cmd[0]) && cmd.some(p => isAbsolute(p) && !existsSync(p))
    return gone ? opencodeMcpCommand(cliVersion) : null
  }
  if (!classified.win32Owned) return null
  if (isPathResolvedCommand(cmd[0])) return null
  const now = opencodeMcpCommand(cliVersion)
  if (missingNodeEntryPaths(asEntry).length > 0) return now
  const nowIsNodeForm = now.length === 2 && isOwnWin32NodeEntry({ command: now[0], args: [now[1]] })
  if (nowIsNodeForm && !sameWin32Path(now[1], cmd[1])) return now
  return null
}

/** Resolve symlink targets so `atomicWrite` writes through instead of replacing the symlink. */
function resolveWriteTarget(path: string): string {
  try {
    if (lstatSync(path).isSymbolicLink()) return realpathSync(path)
  } catch {
    // Missing or unreadable — write at the given path.
  }
  return path
}

/** Add or upgrade PLUR in `opencode.json[c]` via offset edits; an invalid or wrong-shape config is refused untouched. */
export function writeOpencodeConfig(
  configPath: string,
  cliVersion: string,
  options: { upgradePlugin?: boolean } = {},
): WriteOpencodeConfigResult {
  const created = !existsSync(configPath)
  let cfg: Record<string, unknown>
  let source = '', bom = ''
  const edits: Array<{ path: JSONPath; value: unknown }> = []
  if (created) {
    cfg = { $schema: 'https://opencode.ai/config.json' }
  } else {
    let parsed: unknown
    try {
      source = readFileSync(configPath, 'utf8')
      if (source.charCodeAt(0) === 0xfeff) { bom = source[0]; source = source.slice(1) }
      if (!unambiguousJsonc(source)) throw new Error('Invalid or ambiguous JSONC')
      parsed = parseJsonc(source)
    } catch {
      return { created: false, changed: false, ok: false, mcpPlurPreserved: false, mcpPlurUpgraded: false, mcpPlurRepaired: false, mcpPlurLocal: false }
    }
    if (!isPlainObject(parsed)) return { created: false, changed: false, ok: false, mcpPlurPreserved: false, mcpPlurUpgraded: false, mcpPlurRepaired: false, mcpPlurLocal: false }
    cfg = parsed
  }

  if (!validContainers(cfg)) {
    return { created: false, changed: false, ok: false, mcpPlurPreserved: false, mcpPlurUpgraded: false, mcpPlurRepaired: false, mcpPlurLocal: false }
  }

  const before = JSON.stringify(cfg)

  if (options.upgradePlugin !== false) {
    for (const key of ['plugin', 'plugins']) {
      const entries = Array.isArray(cfg[key]) ? cfg[key] as unknown[] : []
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i], spec = pluginSpec(entry), upgraded = upgradePluginSpec(spec)
        if (upgraded === spec) continue
        let path: JSONPath = [key, i]
        if (Array.isArray(entry)) { entry[0] = upgraded; path = [...path, 0] }
        else if (isPlainObject(entry)) { entry.package = upgraded; path = [...path, 'package'] }
        else entries[i] = upgraded
        edits.push({ path, value: upgraded })
      }
    }
  }
  const intent = pluginIntent(pluginEntries(cfg))
  if (!intent.declared && !intent.disabled) {
    const key = Array.isArray(cfg.plugins) ? 'plugins' : 'plugin'
    const existing = Array.isArray(cfg[key])
    const entries = existing ? cfg[key] as unknown[] : []
    entries.push(PLUGIN); cfg[key] = entries
    edits.push({ path: existing ? [key, entries.length - 1] : [key], value: existing ? PLUGIN : entries })
  }

  const rootMcp: Record<string, unknown> = isPlainObject(cfg.mcp) ? cfg.mcp : {}
  const location = mcpLocation(cfg)
  const mcp = location.map
  const mcpPath = location.path
  // Leave existing `mcp.plur` untouched except upgrading PLUR's own legacy npx command (always on win32).
  const launch = opencodeMcpLaunch(cliVersion)
  let mcpPlurUpgraded = false
  let mcpPlurRepinned: { from: string; to: string } | undefined
  if ((launch.local || platform() === 'win32') && isOwnLegacyNpxEntry(mcp.plur, cliVersion)) {
    mcp.plur = { ...mcp.plur, command: launch.command }
    mcpPlurUpgraded = true
    edits.push({ path: [...mcpPath, 'plur', 'command'], value: (mcp.plur as { command: string[] }).command })
  } else if (isOwnLegacyNpxEntry(mcp.plur, cliVersion)) {
    const from = ((mcp.plur as { command: string[] }).command[2]).slice('@plur-ai/mcp@'.length)
    if (from !== cliVersion && olderOrEqual(from, cliVersion)) {
      mcp.plur = { ...mcp.plur, command: launch.command }
      mcpPlurRepinned = { from, to: cliVersion }
      edits.push({ path: [...mcpPath, 'plur', 'command'], value: launch.command })
    }
  }
  let mcpPlurRepaired = false
  const repaired = mcpPlurUpgraded ? null : staleOwnNodeCommand(mcp.plur, cliVersion)
  if (repaired) {
    mcp.plur = { ...(mcp.plur as Record<string, unknown>), command: repaired }
    mcpPlurRepaired = true
    edits.push({ path: [...mcpPath, 'plur', 'command'], value: repaired })
  }
  const rewritten = mcpPlurUpgraded || mcpPlurRepaired || mcpPlurRepinned !== undefined
  const mcpPlurPreserved = !rewritten && mcp.plur !== undefined && mcp.plur !== null
  if (!mcpPlurPreserved && !rewritten) {
    mcp.plur = {
      type: 'local',
      command: launch.command,
      ...(location.native ? { disabled: false } : { enabled: true }),
    }
    edits.push({ path: cfg.mcp === null || cfg.mcp === undefined ? ['mcp'] : [...mcpPath, 'plur'], value: cfg.mcp === null || cfg.mcp === undefined ? mcp : mcp.plur })
  }
  if (location.native) rootMcp.servers = mcp
  cfg.mcp = location.native ? rootMcp : mcp

  const changed = JSON.stringify(cfg) !== before
  if (created || changed) {
    let output = created ? JSON.stringify(cfg, null, 2) + '\n' : source
    if (!created) for (const edit of edits) output = applyEdits(output, modify(output, edit.path, edit.value, {}))
    const target = resolveWriteTarget(configPath)
    atomicWrite(target, bom + output, { mode: credentialFileMode(target, output) })
  }
  return {
    created, changed, ok: true, mcpPlurPreserved, mcpPlurUpgraded, mcpPlurRepaired,
    ...(mcpPlurRepinned ? { mcpPlurRepinned } : {}),
    mcpPlurLocal: launch.local && sameCommand((mcp.plur as { command?: unknown } | undefined)?.command, launch.command),
    ...(rewritten ? { mcpPlurCommand: (mcp.plur as { command: string[] }).command } : {}),
  }
}

/** Status line for `plur init` describing what was written to `mcp.plur` (including `cmd.exe /c npx` when js entry cannot be resolved). */
export function opencodeMcpNote(result: WriteOpencodeConfigResult): string {
  const written = result.mcpPlurCommand ?? []
  const form = written[0]?.toLowerCase() === 'cmd.exe'
    ? `the pinned cmd.exe /c npx fallback (@plur-ai/mcp's js entry could not be resolved): ${written.join(' ')}`
    : `the local launcher (node/node.exe + installed @plur-ai/mcp): ${written.join(' ')}`
  if (result.mcpPlurUpgraded) return `\n  mcp.plur: upgraded to ${form}; other fields kept`
  if (result.mcpPlurRepinned) {
    return `\n  mcp.plur: updated the npx pin ${result.mcpPlurRepinned.from} → ${result.mcpPlurRepinned.to}; other fields kept`
  }
  if (result.mcpPlurRepaired) {
    return `\n  mcp.plur: repaired (the node.exe or @plur-ai/mcp path it named was stale), now ${form}; other fields kept`
  }
  // An existing mcp.plur (a non-default PLUR_PATH, or an enterprise remote
  // store with bearer headers) is left untouched. Say so,
  // so the user learns it from init rather than from where writes landed.
  if (result.mcpPlurPreserved) return '\n  mcp.plur: left as-is (an entry already existed — not overwritten)'
  return ''
}
