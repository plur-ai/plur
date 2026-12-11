/**
 * `plur init` — thin barrel re-exporting the command entry point and all
 * public / test-seam helpers from `./init/`.
 */
export {
  CLAUDE_MD_SECTION,
  PLUR_INSTRUCTIONS_MARKER,
  writePlurSection,
} from './init/templates.js'
export {
  bundledSkillsDir,
  repoFileIsTracked,
  windowsLauncher,
} from './init/shims.js'
export {
  CURSOR_GITIGNORE_LINES,
  mergeHooks as _mergeClaudeHooks,
} from './init/harnesses.js'
export {
  promptIdentity,
  promptTelemetryOptIn,
} from './init/prompts.js'
export { FLAG_SPEC, run } from './init/run.js'

export { resolveMcpEntrypoint as _resolveMcpEntrypoint } from '../lib/entrypoints.js'
export { isPlurHookSpec as _isPlurClaudeHookSpec } from '../lib/hook-command.js'
export {
  buildEnforcementHooks as _buildEnforcementHooks,
  buildEnforcementHooks,
  buildInjectionHooks,
  type HookLaunch,
} from '@plur-ai/gateway/harness'
