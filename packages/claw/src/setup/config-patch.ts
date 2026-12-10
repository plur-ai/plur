import { chmodSync, existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { atomicWrite, CONFIG_FILE_MODE, olderOrEqual, plurNpxPin, plurRoot } from '@plur-ai/core'
import { CLAW_VERSION } from '../version.js'
import {
  PLUGIN_ID,
  isPlainObject,
  type ApplyClawOptions,
  type ClawSections,
  type MergeResult,
  type OpenclawConfig,
  type OpenclawMcpSection,
  type OpenclawMcpServer,
  type OpenclawPluginEntry,
  type OpenclawPluginsSection,
  type SetupStepResult,
} from './types.js'

/**
 * How OpenClaw starts the PLUR server: the launcher `plur init` installed when
 * its server is still there, else npx pinned to this plugin's version. An
 * unpinned npx entry is resolved again on every release and races npx's cache
 * (#1069, #1848). Windows cannot spawn the `.cmd` launcher, so it gets npx.
 */
function mcpLaunch(): { command: string; args: string[] } {
  const bin = join(homedir(), '.plur', 'bin')
  try {
    const { entrypoint } = JSON.parse(readFileSync(join(bin, 'plur-mcp.meta.json'), 'utf8')) as { entrypoint: string }
    if (process.platform !== 'win32' && existsSync(entrypoint) && existsSync(join(bin, 'plur-mcp'))) {
      return { command: join(bin, 'plur-mcp'), args: [] }
    }
  } catch { /* not installed */ }
  return { command: 'npx', args: ['-y', `@plur-ai/mcp@${CLAW_VERSION}`] }
}

export function canonicalBlock(): string {
  return JSON.stringify(
    {
      plugins: {
        entries: {
          [PLUGIN_ID]: { enabled: true },
        },
        slots: { memory: PLUGIN_ID },
        allow: [PLUGIN_ID],
      },
    },
    null,
    2,
  )
}

export function readConfig(path: string): { ok: true; data: OpenclawConfig } | { ok: false; reason: string } {
  try {
    const raw = readFileSync(path, 'utf8')
    if (raw.trim().length === 0) return { ok: true, data: {} }
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) {
      return { ok: false, reason: 'config root is not a JSON object' }
    }
    return { ok: true, data: parsed as OpenclawConfig }
  } catch (err) {
    return { ok: false, reason: (err as Error).message }
  }
}

/**
 * Atomic write through core's temp-file + fsync + rename primitive. A crash
 * mid-write can never leave the user's openclaw.json truncated or corrupt.
 * The file holds OpenClaw's own keys, so it ends up owner-only (0o600) whatever
 * it was before: core keeps an existing file's own mode, so it is set here.
 */
export function writeConfig(path: string, cfg: OpenclawConfig): { ok: true } | { ok: false; reason: string } {
  try {
    atomicWrite(path, JSON.stringify(cfg, null, 2) + '\n', { mode: CONFIG_FILE_MODE })
    if (process.platform !== 'win32') chmodSync(path, CONFIG_FILE_MODE)
    return { ok: true }
  } catch (err) {
    return { ok: false, reason: (err as Error).message }
  }
}

/**
 * A config shape setup/repair would have to DISCARD to proceed: a present
 * `plugins`, `plugins.entries`, `plugins.slots`, `mcp` or `mcp.servers` that is
 * not a plain object. Both paths refuse to write rather than replace it with
 * `{}`, and say which key to fix. Absent keys are fine — they are created.
 */
export function configShapeProblem(cfg: OpenclawConfig): string | null {
  const bad = (v: unknown) => v !== undefined && v !== null && !isPlainObject(v)
  if (bad(cfg.plugins)) return 'plugins is not an object'
  if (isPlainObject(cfg.plugins)) {
    if (bad(cfg.plugins.entries)) return 'plugins.entries is not an object'
    if (bad(cfg.plugins.slots)) return 'plugins.slots is not an object'
  }
  if (bad(cfg.mcp)) return 'mcp is not an object'
  if (isPlainObject(cfg.mcp) && bad(cfg.mcp.servers)) return 'mcp.servers is not an object'
  return null
}

export function readSections(cfg: OpenclawConfig, cloneEntries = false): ClawSections {
  const plugins: OpenclawPluginsSection = isPlainObject(cfg.plugins) ? cfg.plugins : {}
  const rawEntries: Record<string, OpenclawPluginEntry> = isPlainObject(plugins.entries) ? plugins.entries : {}
  const entries = cloneEntries ? { ...rawEntries } : rawEntries
  const slots: Record<string, unknown> = isPlainObject(plugins.slots) ? plugins.slots : {}
  return { plugins, entries, slots }
}

function patchPluginEntry(
  plugins: OpenclawPluginsSection,
  entries: Record<string, OpenclawPluginEntry>,
  enableEntry: boolean,
  seedConfigOnExisting: boolean,
): { enableAlready: boolean; enableChanged: boolean; hooksChanged: boolean } {
  // Foreign plugin entries are deliberately NOT pruned, even when their
  // extensions/<id> directory is absent: that directory is transiently absent
  // during any install or upgrade, and the entry may hold the plugin's API keys.
  // setup only ever adds/updates its own (plur-claw) entry.
  const existing = entries[PLUGIN_ID]
  const enableAlready = !!(existing && existing.enabled === true)
  if (!existing && !enableEntry) {
    return { enableAlready, enableChanged: false, hooksChanged: false }
  }

  // allowConversationAccess is required for the agent_end hook. Only seed it
  // when absent so an explicit user `false` is preserved, never overridden.
  const existingHooks: Record<string, unknown> = isPlainObject(existing?.hooks) ? existing.hooks : {}
  const hooksChanged = existingHooks.allowConversationAccess === undefined
  const nextHooks = hooksChanged
    ? { ...existingHooks, allowConversationAccess: true }
    : { ...existingHooks }
  const enableChanged = enableEntry && (!existing || existing.enabled !== true)

  if (!existing) {
    entries[PLUGIN_ID] = {
      enabled: true,
      config: { auto_learn: true, auto_capture: true },
      hooks: nextHooks,
    }
  } else if (enableChanged || hooksChanged || (seedConfigOnExisting && existing.config === undefined)) {
    const nextEntry: OpenclawPluginEntry = {
      ...existing,
      ...(enableEntry ? { enabled: true } : {}),
      hooks: nextHooks,
    }
    if (seedConfigOnExisting && nextEntry.config === undefined) {
      nextEntry.config = { auto_learn: true, auto_capture: true }
    }
    entries[PLUGIN_ID] = nextEntry
  }
  plugins.entries = entries
  return { enableAlready, enableChanged, hooksChanged }
}

function patchAllowList(plugins: OpenclawPluginsSection): boolean {
  // An absent plugins.allow means "allow all plugins"; leave absent or empty []
  // untouched. Only append plur-claw when the user maintains a non-empty allow list.
  const allowCurrent = plugins.allow
  if (Array.isArray(allowCurrent) && allowCurrent.length > 0 && !allowCurrent.includes(PLUGIN_ID)) {
    plugins.allow = [...allowCurrent, PLUGIN_ID]
    return true
  }
  return false
}

function patchMcpConfig(cfg: OpenclawConfig): boolean {
  const mcp: OpenclawMcpSection = isPlainObject(cfg.mcp) ? cfg.mcp : {}
  const servers: Record<string, OpenclawMcpServer> = isPlainObject(mcp.servers) ? mcp.servers : {}
  let changed = false
  if (!servers.plur) {
    servers.plur = { ...mcpLaunch(), env: { PLUR_PATH: plurRoot() } }
    changed = true
  } else {
    // An npx entry an earlier setup wrote, unpinned or pinned to an older
    // version, moves with this plugin. A newer pin or a custom entry stays.
    const pin = typeof servers.plur.command === 'string'
      ? plurNpxPin({ command: servers.plur.command, args: servers.plur.args })
      : null
    const launch = mcpLaunch()
    if (
      pin !== null &&
      (pin === 'latest' || olderOrEqual(pin, CLAW_VERSION)) &&
      (launch.command !== servers.plur.command || JSON.stringify(launch.args) !== JSON.stringify(servers.plur.args))
    ) {
      servers.plur = { ...servers.plur, ...launch }
      changed = true
    }
  }
  mcp.servers = servers
  cfg.mcp = mcp
  return changed
}

export function applyClawConfig(cfg: OpenclawConfig, opts: ApplyClawOptions): MergeResult {
  const { plugins, entries, slots } = readSections(cfg, true)
  const { enableAlready, enableChanged, hooksChanged } = patchPluginEntry(
    plugins,
    entries,
    opts.enableEntry ?? true,
    opts.seedConfigOnExisting ?? true,
  )

  const slotAlready = slots.memory === PLUGIN_ID
  const slotForeign = !slotAlready && slots.memory ? String(slots.memory) : undefined
  const slotChanged = (opts.setSlot ?? true) && !slotAlready && !slotForeign
  if (slotChanged) {
    slots.memory = PLUGIN_ID
    plugins.slots = slots
  } else if (opts.touchAllow || opts.touchMcp) {
    plugins.slots = slots
  }

  const allowChanged = opts.touchAllow ? patchAllowList(plugins) : false
  cfg.plugins = plugins
  const mcpChanged = opts.touchMcp ? patchMcpConfig(cfg) : false

  return {
    cfg,
    anyChanged: enableChanged || slotChanged || allowChanged || mcpChanged || hooksChanged,
    enableChanged,
    enableAlready,
    slotChanged,
    slotAlready,
    ...(slotForeign ? { slotForeign } : {}),
  }
}

export function mergeEnable(cfg: OpenclawConfig): MergeResult {
  return applyClawConfig(cfg, { touchMcp: true, touchAllow: true })
}

export function foreignSlotStep(holder: string): SetupStepResult {
  return {
    step: 'slot_selected',
    status: 'fail',
    detail: `plugins.slots.memory is ${holder}, expected ${PLUGIN_ID} — left as is (another plugin owns memory); ` +
      `set it to ${PLUGIN_ID} yourself if PLUR should own it`,
  }
}
