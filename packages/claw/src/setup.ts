import { existsSync } from 'node:fs'
import {
  canonicalBlock,
  configShapeProblem,
  foreignSlotStep,
  mergeEnable,
  readConfig,
  writeConfig,
} from './setup/config-patch.js'
import {
  discoveryStep,
  formatReport,
  runDoctor,
  runDoctorCli,
  runtimeRegistrationStep,
} from './setup/doctor.js'
import { runRepair, runRepairCli } from './setup/repair.js'
import {
  PLUGIN_ID,
  resolveConfigPath,
  type SetupReport,
  type SetupStatus,
  type SetupStep,
} from './setup/types.js'

export {
  configShapeProblem,
  formatReport,
  runDoctor,
  runDoctorCli,
  runRepair,
  runRepairCli,
  type SetupReport,
  type SetupStatus,
  type SetupStep,
}

export function runSetup(opts: { configPath?: string; openclawHome?: string } = {}): SetupReport {
  const path = opts.configPath ?? resolveConfigPath()
  const report: SetupReport = {
    path,
    steps: [{ step: 'package_present', status: 'ok' }, discoveryStep(opts.openclawHome)],
  }

  const tailPending = () => {
    report.steps.push({
      step: 'reload_required',
      status: 'pending',
      detail: 'restart the OpenClaw gateway so the plugin loader re-reads config',
    })
    report.steps.push(runtimeRegistrationStep(opts.openclawHome))
  }

  const failWithFallback = (enableDetail: string, slotDetail: string): SetupReport => {
    report.steps.push({ step: 'plugin_enabled', status: 'fail', detail: enableDetail })
    report.steps.push({ step: 'slot_selected', status: 'fail', detail: slotDetail })
    report.fallbackBlock = canonicalBlock()
    tailPending()
    return report
  }

  if (!existsSync(path)) {
    return failWithFallback(`config file not found: ${path}`, 'config file missing')
  }

  const readRes = readConfig(path)
  if (!readRes.ok) {
    return failWithFallback(readRes.reason, 'config unreadable')
  }

  const shape = configShapeProblem(readRes.data)
  if (shape) {
    return failWithFallback(`${shape} — left untouched; fix it by hand, or add the block below`, 'config left untouched')
  }

  const merged = mergeEnable(readRes.data)
  if (merged.anyChanged) {
    const w = writeConfig(path, merged.cfg)
    if (!w.ok) return failWithFallback(w.reason, 'write failed')
  }

  report.steps.push({
    step: 'plugin_enabled',
    status: merged.anyChanged ? (merged.enableChanged ? 'ok' : 'skip') : (merged.enableAlready ? 'skip' : 'ok'),
    detail: merged.anyChanged
      ? (merged.enableChanged ? undefined : 'already enabled')
      : (merged.enableAlready ? 'already enabled' : undefined),
  })
  report.steps.push(merged.slotForeign ? foreignSlotStep(merged.slotForeign) : {
    step: 'slot_selected',
    status: merged.anyChanged ? (merged.slotChanged ? 'ok' : 'skip') : (merged.slotAlready ? 'skip' : 'ok'),
    detail: merged.anyChanged
      ? (merged.slotChanged ? undefined : `already set to ${PLUGIN_ID}`)
      : (merged.slotAlready ? `already set to ${PLUGIN_ID}` : undefined),
  })
  tailPending()
  return report
}

export function runSetupCli(): number {
  const report = runSetup()
  process.stdout.write(formatReport(report) + '\n')
  const failed = report.steps.some((s) => s.status === 'fail')
  return failed ? 1 : 0
}

// Auto-run when executed directly (postinstall)
const isMain = typeof process !== 'undefined' && process.argv[1]?.endsWith('setup.js')
if (isMain) {
  process.exit(runSetupCli())
}
