/**
 * `plur doctor` — thin barrel re-exporting the command entry point and all
 * public / test-seam helpers from `./doctor/`.
 */
export type {
  ClaudeCodeMcpReport,
  ConfigFileReport,
  DoctorReport,
  HookShimReport,
  OpencodePluginLookup,
  OpencodeReport,
  StoreProblem,
  VcRuntimeDiagnosis,
} from './doctor/types.js'
export {
  _hasAnyPlurHook,
  checkOpencodePluginPublished,
  hookHarnesses,
  inspectClaudeCodeMcp,
  readyLine,
  staleEventHookTimeouts,
} from './doctor/checks-install.js'
export {
  findStoreProblems,
  invalidConfigKeyLines,
  legacyScopeEntryLines,
  readInvalidConfigKeys,
  readPinOverflow,
  packChecksPass,
  readUnregisteredPacks,
  unregisteredPackLines,
} from './doctor/checks-store.js'
export {
  embedderWithVcRuntime,
  embeddingNetworkHint,
  resolveProbeTimeoutMs,
  VC_RUNTIME_DLLS,
  vcRuntimeDiagnosis,
  vcRuntimeFolder,
  vcRuntimeMissing,
} from './doctor/probes.js'
export {
  nextStepProse,
  opencodeResolvableLines,
  printText,
} from './doctor/format.js'
export {
  FLAG_SPEC,
  overallResult,
  run,
} from './doctor/report.js'
