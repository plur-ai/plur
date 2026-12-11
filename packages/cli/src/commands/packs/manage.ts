import type { Plur } from '@plur-ai/core'
import type { GlobalFlags } from '../../plur.js'
import { exit, outputInfo, outputJson, outputText, shouldOutputJson } from '../../output.js'

export function runPacksUninstall(plur: Plur, name: string | undefined, flags: GlobalFlags): void {
  if (!name) {
    exit(1, `Usage: plur packs uninstall <name>

Use 'plur packs list' to see installed packs.`)
  }
  const result = plur.uninstallPack(name)
  if (shouldOutputJson(flags)) {
    outputJson(result)
  } else {
    outputInfo(`Uninstalled pack "${result.name}": ${result.engram_count} engrams removed`, flags)
  }
}

/**
 * Re-baseline installed packs' registry integrity from v1 to sha256:v2:
 * (ENGRAM-STANDARD-v1 §5.5). Dry run unless --yes is given; never writes without --yes.
 */
export function runPacksMigrateIntegrity(plur: Plur, apply: boolean, flags: GlobalFlags): void {
  const report = plur.migratePackIntegrity({ dryRun: !apply })
  if (shouldOutputJson(flags)) {
    outputJson(report)
    return
  }
  for (const p of report.packs) {
    const detail = p.baseline === 'carried-from-v1'
      ? ' (carried from v1, not checked again against its source: its recorded source is not a local pack directory)'
      : p.baseline === 'source-verified'
        ? ' (re-verified against its recorded source)'
        : p.reason === 'differs-from-source'
          ? ' (matches its v1 value but not its recorded source)'
          : p.reason === 'differs-from-v1'
            ? ' (no longer matches its v1 value)'
            : ''
    outputText(`${p.dir}${p.name && p.name !== p.dir ? ` (${p.name})` : ''}: ${p.action}${detail}`)
  }
  outputText(report.dry_run
    ? `Dry run: ${report.migrated} pack(s) would be re-baselined to sha256:v2:. Re-run with --yes to apply.`
    : `${report.migrated} pack(s) re-baselined to sha256:v2:.`)
  if (report.carried > 0) {
    outputText(`${report.carried} of them ${report.dry_run ? 'would be' : 'were'} carried from v1 and not checked again against their source: `
      + 'a v1 match cannot see bytes moved between SKILL.md and engrams.yaml, or an added manifest.yaml, '
      + 'so the new value inherits v1\'s trust and certifies nothing. `plur packs list` marks them. '
      + 'Reinstall them from a trusted source to get a verified baseline.')
  }
  if (report.packs.some(p => p.action === 'skipped-ambiguous-legacy-row')) {
    outputText('Packs marked skipped-ambiguous-legacy-row share one registry row, written by an older PLUR, '
      + 'with another installed pack of the same name, and nothing records which of them it belongs to. '
      + 'Reinstall each of them from a trusted source: each then gets a row of its own, keyed by its directory.')
  }
  if (report.packs.some(p => p.action === 'skipped-modified')) {
    outputText('Packs marked skipped-modified keep their v1 value: they no longer match it, or they match it '
      + 'but differ from what their recorded source installs — re-hashing them would hide the change. '
      + 'Reinstall them from a trusted source.')
  }
}
