import { homedir } from 'node:os'
import { join } from 'node:path'

export const PLUGIN_ID = 'plur-claw'

export type OpenclawPluginEntry = {
  enabled?: boolean
  config?: Record<string, unknown>
  hooks?: Record<string, unknown>
  [k: string]: unknown
}

export type OpenclawPluginsSection = {
  entries?: Record<string, OpenclawPluginEntry>
  slots?: Record<string, unknown>
  allow?: unknown
  [k: string]: unknown
}

export type OpenclawMcpServer = {
  command?: string
  args?: string[]
  env?: Record<string, string>
  [k: string]: unknown
}

export type OpenclawMcpSection = {
  servers?: Record<string, OpenclawMcpServer>
  [k: string]: unknown
}

export type OpenclawConfig = {
  plugins?: OpenclawPluginsSection
  mcp?: OpenclawMcpSection
  [k: string]: unknown
}

export type SetupStep =
  | 'package_present'
  | 'plugin_discovered'
  | 'plugin_enabled'
  | 'slot_selected'
  | 'allow_gated'
  | 'orphaned_entries'
  | 'reload_required'
  | 'runtime_registered'
  | 'telemetry_optin'
  | 'semantic_search'

export type SetupStatus = 'ok' | 'skip' | 'fail' | 'pending' | 'warn'

export type SetupStepResult = {
  step: SetupStep
  status: SetupStatus
  detail?: string
}

export type SetupReport = {
  path: string
  steps: SetupStepResult[]
  fallbackBlock?: string
}

export type MergeResult = {
  cfg: OpenclawConfig
  anyChanged: boolean
  enableChanged: boolean
  enableAlready: boolean
  slotChanged: boolean
  slotAlready: boolean
  /** Another plugin holds plugins.slots.memory — left as is. */
  slotForeign?: string
}

export type ApplyClawOptions = {
  touchMcp: boolean
  touchAllow: boolean
  /** Seed default `config` on an existing entry that lacks one (setup does; repair preserves). */
  seedConfigOnExisting?: boolean
  /** When false, only mutate `plugins.entries[PLUGIN_ID]` if it already exists or `enableEntry` is true. */
  enableEntry?: boolean
  /** When false, leave `plugins.slots.memory` untouched. */
  setSlot?: boolean
}

export type ClawSections = {
  plugins: OpenclawPluginsSection
  entries: Record<string, OpenclawPluginEntry>
  slots: Record<string, unknown>
}

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

export function resolveOpenclawHome(): string {
  const envHome = process.env.OPENCLAW_HOME
  return envHome && envHome.trim().length > 0 ? envHome : join(homedir(), '.openclaw')
}

export function resolveConfigPath(): string {
  return join(resolveOpenclawHome(), 'openclaw.json')
}
