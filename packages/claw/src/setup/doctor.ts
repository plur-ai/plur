import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveTelemetry, semanticSearchProblem } from '@plur-ai/core'
import { readConfig, readSections } from './config-patch.js'
import {
  PLUGIN_ID,
  resolveConfigPath,
  resolveOpenclawHome,
  type OpenclawConfig,
  type OpenclawPluginEntry,
  type SetupReport,
  type SetupStatus,
  type SetupStepResult,
} from './types.js'

export function discoveryStep(openclawHome?: string): SetupStepResult {
  const home = openclawHome ?? resolveOpenclawHome()
  const extPath = join(home, 'extensions', PLUGIN_ID)
  if (existsSync(extPath)) {
    return { step: 'plugin_discovered', status: 'ok', detail: extPath }
  }
  return {
    step: 'plugin_discovered',
    status: 'fail',
    detail: `extensions dir missing: ${extPath} — run \`openclaw plugins install @plur-ai/claw\``,
  }
}

export function runtimeRegistrationStep(openclawHome?: string): SetupStepResult {
  const home = openclawHome ?? resolveOpenclawHome()
  const entrypoint = join(home, 'extensions', PLUGIN_ID, 'dist', 'index.js')
  if (existsSync(entrypoint)) {
    return { step: 'runtime_registered', status: 'ok', detail: 'plugin entrypoint verified' }
  }
  return {
    step: 'runtime_registered',
    status: 'pending',
    detail: 'run `openclaw plugins install @plur-ai/claw` then restart OpenClaw',
  }
}

// Detects plugins.entries[<id>] whose extensions/<id> directory is absent —
// orphaned entries that may still hold credentials (plur-claw's own included).
//   1. NON-DESTRUCTIVE: it only warns; never deletes or mutates config
//      (extensions/<id> is transiently absent during installs).
//   2. USER-INVOKED: only from runDoctor, never the postinstall setup path.
//   3. CONSERVATIVE: silent when extensions/ itself is absent; the warning says
//      it is advisory and that the user, not claw, must remove anything.
export function orphanedEntriesStep(
  cfg: OpenclawConfig,
  configPath: string,
  openclawHome?: string,
): SetupStepResult {
  const { entries } = readSections(cfg)
  const home = openclawHome ?? resolveOpenclawHome()
  const extensionsDir = join(home, 'extensions')

  if (!existsSync(extensionsDir)) {
    return {
      step: 'orphaned_entries',
      status: 'skip',
      detail: `extensions dir absent (${extensionsDir}) — cannot assess orphaned entries`,
    }
  }

  const orphaned = Object.keys(entries).filter((id) => !existsSync(join(extensionsDir, id)))
  if (orphaned.length === 0) {
    return { step: 'orphaned_entries', status: 'ok', detail: 'every plugins.entries id has a backing extension' }
  }

  const noun = orphaned.length === 1 ? 'entry has' : 'entries have'
  return {
    step: 'orphaned_entries',
    status: 'warn',
    detail:
      `${orphaned.length} plugins.entries ${noun} no backing extension: ${orphaned.join(', ')}. ` +
      `ADVISORY ONLY — nothing was changed. This may be a genuinely-orphaned entry (the plugin was ` +
      `uninstalled but its config, including any embedded API keys, still lingers), OR a false positive if ` +
      `the extension is transiently absent during an in-progress install/upgrade. claw never deletes foreign ` +
      `config; if you have confirmed the plugin is uninstalled, remove the entry by hand from ${configPath}.`,
  }
}

function telemetryStep(opts: { env?: NodeJS.ProcessEnv; telemetryConfigPath?: string }): SetupStepResult {
  const r = resolveTelemetry({ env: opts.env, configPath: opts.telemetryConfigPath })
  const sourceLabel =
    r.source === 'env' ? 'PLUR_TELEMETRY env' : r.source === 'config' ? r.configPath : 'default (off)'
  if (r.state === 'on') return { step: 'telemetry_optin', status: 'ok', detail: `on — ${sourceLabel}` }
  return { step: 'telemetry_optin', status: 'skip', detail: `off — ${sourceLabel}` }
}

function checkPluginEnabled(entry: OpenclawPluginEntry | undefined): SetupStepResult {
  if (!entry) {
    return {
      step: 'plugin_enabled',
      status: 'fail',
      detail: `no entry for ${PLUGIN_ID} in plugins.entries — run \`npx @plur-ai/claw setup\``,
    }
  }
  if (entry.enabled !== true) {
    return {
      step: 'plugin_enabled',
      status: 'fail',
      detail: `plugins.entries.${PLUGIN_ID}.enabled is not true`,
    }
  }
  return { step: 'plugin_enabled', status: 'ok' }
}

function checkMemorySlot(memorySlot: unknown): SetupStepResult {
  if (memorySlot === PLUGIN_ID) {
    return { step: 'slot_selected', status: 'ok', detail: `memory → ${PLUGIN_ID}` }
  }
  if (!memorySlot) {
    return {
      step: 'slot_selected',
      status: 'fail',
      detail: 'plugins.slots.memory not set — run `npx @plur-ai/claw setup`',
    }
  }
  return {
    step: 'slot_selected',
    status: 'fail',
    detail: `plugins.slots.memory is ${String(memorySlot)}, expected ${PLUGIN_ID}`,
  }
}

function checkAllowList(allowList: unknown): SetupStepResult {
  if (Array.isArray(allowList) && allowList.length === 0) {
    return {
      step: 'allow_gated',
      status: 'fail',
      detail: `plugins.allow is empty — all plugins are gated; run \`npx @plur-ai/claw setup\` to add ${PLUGIN_ID}`,
    }
  }
  if (Array.isArray(allowList) && allowList.length > 0 && !allowList.includes(PLUGIN_ID)) {
    return {
      step: 'allow_gated',
      status: 'fail',
      detail: `${PLUGIN_ID} is not in plugins.allow (${allowList.join(', ')}) — run \`npx @plur-ai/claw setup\` to add it`,
    }
  }
  return { step: 'allow_gated', status: 'ok' }
}

export function formatReport(r: SetupReport): string {
  const symbol = (s: SetupStatus) =>
    s === 'ok' ? '✓' : s === 'skip' ? '·' : s === 'pending' ? '…' : s === 'warn' ? '⚠' : '✗'
  const lines = [`PLUR setup → ${r.path}`]
  for (const s of r.steps) {
    const tag = s.step.replace(/_/g, ' ')
    lines.push(`  ${symbol(s.status)} ${tag}${s.detail ? `  — ${s.detail}` : ''}`)
  }
  if (r.fallbackBlock) {
    lines.push('')
    lines.push('Could not write config automatically. Add this block manually:')
    lines.push(r.fallbackBlock)
  }
  return lines.join('\n')
}

export function runDoctor(
  opts: { configPath?: string; openclawHome?: string; env?: NodeJS.ProcessEnv; telemetryConfigPath?: string } = {},
): SetupReport {
  const path = opts.configPath ?? resolveConfigPath()
  const report: SetupReport = {
    path,
    steps: [{ step: 'package_present', status: 'ok' }, discoveryStep(opts.openclawHome)],
  }

  const tailPending = () => {
    report.steps.push({
      step: 'reload_required',
      status: 'pending',
      detail: 'cannot verify OpenClaw gateway reload state from here',
    })
    report.steps.push(runtimeRegistrationStep(opts.openclawHome))
    report.steps.push(telemetryStep(opts))
    const semantic = semanticSearchProblem(process.env.PLUR_PATH || join(homedir(), '.plur'))
    if (semantic) report.steps.push({ step: 'semantic_search', status: 'warn', detail: semantic })
  }

  if (!existsSync(path)) {
    report.steps.push({
      step: 'plugin_enabled',
      status: 'fail',
      detail: `config file not found: ${path} — run \`npx @plur-ai/claw setup\``,
    })
    report.steps.push({ step: 'slot_selected', status: 'fail', detail: 'config file missing' })
    tailPending()
    return report
  }

  const readRes = readConfig(path)
  if (!readRes.ok) {
    report.steps.push({ step: 'plugin_enabled', status: 'fail', detail: readRes.reason })
    report.steps.push({ step: 'slot_selected', status: 'fail', detail: 'config unreadable' })
    tailPending()
    return report
  }

  const cfg = readRes.data
  const { plugins, entries, slots } = readSections(cfg)
  report.steps.push(checkPluginEnabled(entries[PLUGIN_ID]))
  report.steps.push(checkMemorySlot(slots.memory))
  report.steps.push(checkAllowList(plugins.allow))
  report.steps.push(orphanedEntriesStep(cfg, path, opts.openclawHome))
  tailPending()
  return report
}

export function runDoctorCli(): number {
  const report = runDoctor()
  process.stdout.write(formatReport(report) + '\n')
  const failed = report.steps.some((s) => s.status === 'fail')
  return failed ? 1 : 0
}
