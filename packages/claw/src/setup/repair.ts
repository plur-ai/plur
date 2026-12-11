import { existsSync } from 'node:fs'
import { applyClawConfig, configShapeProblem, readConfig, writeConfig } from './config-patch.js'
import { formatReport, runDoctor } from './doctor.js'
import { PLUGIN_ID, resolveConfigPath, type OpenclawConfig, type SetupReport } from './types.js'

export function runRepair(opts: { configPath?: string; openclawHome?: string } = {}): SetupReport {
  const path = opts.configPath ?? resolveConfigPath()

  // Diagnose first — repair only acts on steps doctor reports as failing.
  const pre = runDoctor({ configPath: path, openclawHome: opts.openclawHome })
  const enableFailed = pre.steps.find((s) => s.step === 'plugin_enabled')!.status === 'fail'
  const slotFailed = pre.steps.find((s) => s.step === 'slot_selected')!.status === 'fail'

  // Only treat an absent conversation-access setting as missing, so an explicit
  // `false` is preserved and never re-granted.
  let hooksMissing = false
  if (existsSync(path)) {
    const peek = readConfig(path)
    if (peek.ok) {
      const entry = peek.data.plugins?.entries?.[PLUGIN_ID]
      hooksMissing = entry?.hooks?.allowConversationAccess === undefined
    }
  }

  if (!enableFailed && !slotFailed && !hooksMissing) return pre

  let cfg: OpenclawConfig = {}
  if (existsSync(path)) {
    const readRes = readConfig(path)
    if (!readRes.ok) return pre
    cfg = readRes.data
  }
  // Never discard a value it cannot read as an object.
  if (configShapeProblem(cfg)) return pre

  const repaired = applyClawConfig(cfg, {
    touchMcp: false,
    touchAllow: false,
    seedConfigOnExisting: false,
    enableEntry: enableFailed,
    setSlot: slotFailed,
  })

  if (repaired.anyChanged) {
    const w = writeConfig(path, repaired.cfg)
    if (!w.ok) return pre
  }

  return runDoctor({ configPath: path, openclawHome: opts.openclawHome })
}

export function runRepairCli(): number {
  const report = runRepair()
  const rendered = formatReport(report).replace(/^PLUR setup →/, 'PLUR repair →')
  process.stdout.write(rendered + '\n')
  const failed = report.steps.some((s) => s.status === 'fail')
  return failed ? 1 : 0
}
