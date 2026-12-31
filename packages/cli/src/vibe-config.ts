/**
 * Mistral Vibe's user files: `config.toml` (`[[mcp_servers]]`) and `hooks.toml`
 * (`[[hooks]]`, timeouts in seconds, names unique across all of the user's hook files).
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { pruneBackups, writeWithBackup } from '@plur-ai/core'
import { isPlurHookCommand } from './lib/hook-command.js'
import { addTomlItem, readTomlList, removeTomlItems, setTomlFields, type TomlFields, type TomlItem } from './lib/toml-list.js'
import { vibeConfigPath, vibeHooksPath } from './lib/vibe-paths.js'
import { buildMcpServerEntry, healPlurMcpEntry, isPlurLaunch, type McpServerEntry } from './mcp-config.js'

/**
 * No `pre_tool` guard: the session-start and prompt hooks mark the session
 * started, so it would only cost a process on every tool call.
 */
export function buildVibeHooks(cmd: string): TomlFields[] {
  const hook = (name: string, type: string, sub: string, timeout: number, description: string): TomlFields =>
    ({ name: `plur-${name}`, type, command: `${cmd} ${sub}`, timeout, description: `PLUR: ${description}` })
  return [
    hook('session-start', 'session_start', 'hook-host vibe session-start', 25, 'load memory'),
    hook('inject', 'pre_agent', 'hook-host vibe inject', 25, 'recall for this message'),
    hook('post-tool', 'post_tool', 'hook-host vibe post-tool', 10, 'remind the agent to save what it learned'),
    hook('auto-rate', 'post_agent', 'hook-auto-rate vibe', 10, 'rate the recalled memories'),
    hook('session-end', 'session_end', 'hook-host vibe session-end', 10, 'clean up and send queued team memories'),
  ]
}

const isOwnHook = (h: TomlItem) => typeof h.command === 'string' && isPlurHookCommand(h.command)
/** A PLUR hook the user wired by hand, e.g. through a script of their own. */
const isHandMadePlurHook = (h: TomlItem) => !isOwnHook(h) && (/^plur-/.test(String(h.name)) || /plur/i.test(String(h.command)))

const read = (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : ''

function write(path: string, text: string, before: string): void {
  mkdirSync(dirname(path), { recursive: true })
  if (!existsSync(path)) { writeFileSync(path, text, { flag: 'wx' }); return }
  if (writeWithBackup(path, text, before) !== null) pruneBackups(realpathSync(path), 3)
}

export function installVibeHooks(cmd: string, path = vibeHooksPath()): string {
  const before = read(path)
  let hooks: TomlItem[]
  try { hooks = readTomlList(before, 'hooks') } catch (err) {
    return `skipped — ${path} was not changed: ${(err as Error).message}. Fix it by hand, then re-run \`plur init --vibe\``
  }
  if (hooks.some(isHandMadePlurHook)) {
    return `skipped — ${path} already has your own PLUR hooks, and both sets would recall twice. Remove yours, then re-run \`plur init --vibe\` to use these`
  }
  const own = hooks.filter(isOwnHook), wanted = buildVibeHooks(cmd)
  if (JSON.stringify(own) === JSON.stringify(wanted)) return 'already up to date'
  const cleared = removeTomlItems(before, 'hooks', isOwnHook)
  if (cleared.kept > 0) return `skipped — a PLUR hook in ${path} has a comment inside it; remove that hook by hand, then re-run \`plur init --vibe\``
  write(path, wanted.reduce((text, h) => addTomlItem(text, 'hooks', h), cleared.text), before)
  return own.length > 0 ? 'upgraded' : 'installed'
}

const isPlurServer = (s: TomlItem) => s.name === 'plur'

export function installVibeMcp(path = vibeConfigPath()): string {
  const before = read(path)
  let servers: TomlItem[]
  try { servers = readTomlList(before, 'mcp_servers') } catch (err) {
    return `skipped — ${path} was not changed: ${(err as Error).message}. Fix it by hand, then re-run \`plur init --vibe\``
  }
  const at = servers.findIndex(isPlurServer)
  if (at < 0) {
    const { command, args, env } = buildMcpServerEntry()
    write(path, addTomlItem(before, 'mcp_servers', { name: 'plur', transport: 'stdio', command, args, ...(env ? { env } : {}) }), before)
    return 'registered'
  }
  const config = { mcpServers: { plur: { ...servers[at] } as unknown as McpServerEntry } }
  const healed = typeof servers[at].command === 'string' ? healPlurMcpEntry(config) : null
  if (!healed) return 'already registered'
  const { command, args } = config.mcpServers.plur
  write(path, setTomlFields(before, 'mcp_servers', at, { command, args }), before)
  return healed
}

/** For `plur doctor`; a file that cannot be read counts as not wired. */
export function vibeWiring(path: string, key: 'hooks' | 'mcp_servers'): boolean {
  try {
    const items = readTomlList(read(path), key)
    return key === 'mcp_servers' ? items.some(isPlurServer) : items.some(h => isOwnHook(h) || isHandMadePlurHook(h))
  } catch { return false }
}

const HOOK_KEYS = new Set(['name', 'type', 'command', 'timeout', 'description'])
const SERVER_KEYS = new Set(['name', 'transport', 'command', 'args'])
const only = (item: TomlItem, keys: Set<string>) => Object.keys(item).every(k => keys.has(k))

/** `text` without what PLUR wrote, and what stays because the user changed it. */
export function removeFromVibe(text: string, key: 'hooks' | 'mcp_servers'): { text: string; removed: number; kept: string[] } {
  const plur = key === 'hooks' ? (i: TomlItem) => isOwnHook(i) || isHandMadePlurHook(i) : isPlurServer
  const own = key === 'hooks'
    ? (i: TomlItem) => isOwnHook(i) && only(i, HOOK_KEYS)
    : (i: TomlItem) => isPlurServer(i) && isPlurLaunch(i) && only(i, SERVER_KEYS)
  const r = removeTomlItems(text, key, own)
  const kept = readTomlList(r.text, key).filter(plur)
    .map(i => key === 'hooks' ? `the hook "${String(i.name)}" runs PLUR and has settings PLUR did not write` : 'the "plur" MCP server has settings PLUR did not write')
  return { text: r.text, removed: r.removed, kept }
}
