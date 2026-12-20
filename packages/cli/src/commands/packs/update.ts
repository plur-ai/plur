import type { Plur, UpdatePackOptions, UpdatePackResult } from '@plur-ai/core'
import type { GlobalFlags } from '../../plur.js'
import { exit, outputInfo, outputJson, outputText, shouldOutputJson } from '../../output.js'

export interface PacksUpdateCliOptions {
  source?: string
  scope?: string
  acceptGlobal?: boolean
  allowDowngrade?: boolean
  force?: boolean
}

function toCoreUpdateOptions(opts: PacksUpdateCliOptions): UpdatePackOptions {
  const out: UpdatePackOptions = { requireIntegrity: true }
  if (opts.source !== undefined) out.source = opts.source
  if (opts.scope !== undefined) out.scope = opts.scope
  if (opts.acceptGlobal) out.acceptGlobal = true
  if (opts.allowDowngrade) out.allowDowngrade = true
  if (opts.force) out.allowModified = true
  return out
}

function printUpdateSummary(result: UpdatePackResult, flags: GlobalFlags): void {
  const hasVersions = Boolean(result.from_version || result.to_version)
  const versionLine = hasVersions
    ? ` (${result.from_version ?? 'unknown'} → ${result.to_version ?? 'unknown'})`
    : ''
  outputInfo(`Updated pack "${result.name}"${versionLine}`, flags)
  if (result.downgraded) {
    outputText(`  ⚠ Downgrade applied (${result.from_version} → ${result.to_version}) via --allow-downgrade`)
  }
  if (result.target_scope) {
    outputInfo(`  Scope:     ${result.target_scope}`, flags)
  }
  if (result.flattened_scopes.length > 0 && result.target_scope) {
    outputInfo(`  Flattened: ${result.flattened_scopes.join(', ')} → ${result.target_scope}`, flags)
  }
  outputInfo(
    `  Changes:   +${result.added.length} added, ~${result.modified.length} modified, -${result.removed.length} retired, ${result.unchanged.length} unchanged`,
    flags,
  )
}

export async function runPacksUpdate(
  plur: Plur,
  name: string | undefined,
  opts: PacksUpdateCliOptions,
  flags: GlobalFlags,
): Promise<void> {
  if (!name) {
    exit(1, 'Usage: plur packs update <name> [--source <path-or-url>] [--scope <scope>] [--accept-global] [--allow-downgrade] [--force]\n\n'
      + "Use 'plur packs list' to see installed packs.")
  }
  const result = await plur.updatePack(name, toCoreUpdateOptions(opts))
  if (shouldOutputJson(flags)) outputJson(result)
  else printUpdateSummary(result, flags)
}
