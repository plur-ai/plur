import { homedir } from 'os'
import { join } from 'path'
import type { Plur } from '@plur-ai/core'
import type { GlobalFlags } from '../../plur.js'
import { exit, outputInfo, outputJson, outputText, shouldOutputJson } from '../../output.js'

const EXPORT_USAGE = `Usage: plur packs export <name> [options]

Options:
  --domain <domain>    Filter by domain prefix (e.g. "mcp", "trading")
  --scope <scope>      Filter by scope (e.g. "global", "project:myapp")
  --tags <t1,t2>       Filter by tags (comma-separated)
  --type <type>        Filter by type (behavioral|procedural|architectural|terminological)
  --description <desc> Pack description
  --creator <name>     Creator name
  --version <semver>   Pack version (default: 1.0.0)
  --license <spdx>     Licence for the pack as a collection. REQUIRED unless
                       provenance.default_license is set in config. Use
                       "unlicensed" to grant nothing explicitly.
  --output <dir>       Output directory (default: ~/plur-packs/<name>)
  --no-provenance      Leave out the record of where each engram came from.
                       Provenance is included by default: a pack is how engrams
                       leave your machine, which is where their origin starts
                       to matter to somebody else.`

export interface PacksExportOptions {
  domain?: string
  scope?: string
  tags?: string[]
  type?: string
  outputDir?: string
  description?: string
  creator?: string
  license?: string
  version?: string
  provenance: boolean
}

type ExportResult = ReturnType<Plur['exportPack']>

function printExportText(name: string, result: ExportResult, flags: GlobalFlags): void {
  // Export confirmation → suppressed by --quiet; the privacy findings
  // below (blocked/warned engrams) stay loud — the pack differs from
  // what was requested.
  outputInfo(`Exported pack "${name}":`, flags)
  outputInfo(`  Engrams:    ${result.engram_count}`, flags)
  outputInfo(`  Path:       ${result.path}`, flags)
  outputInfo(`  Integrity:  ${result.integrity}`, flags)
  outputInfo(`  Match terms: ${result.match_terms.join(', ') || '(none)'}`, flags)

  if (result.not_served) {
    outputText('')
    outputText(`  Left out (${result.not_served.length}; a pack carries no draft, replaced, forgotten or expired memory):`)
    for (const left of result.not_served) outputText(`    ${left.engram_id}: ${left.reason}`)
  }

  if (!result.privacy.clean) {
    const blocked = result.privacy.issues.filter(i => i.type === 'secret' || i.type === 'private_visibility')
    const warnings = result.privacy.issues.filter(i => i.type !== 'secret' && i.type !== 'private_visibility')
    if (blocked.length > 0) {
      outputText('')
      outputText(`  Blocked (${blocked.length} engrams excluded):`)
      for (const issue of blocked) outputText(`    ${issue.engram_id}: ${issue.type} — ${issue.detail}`)
    }
    if (warnings.length > 0) {
      outputText('')
      outputText('  Warnings (included but review recommended):')
      for (const issue of warnings) outputText(`    ${issue.engram_id}: ${issue.type} — ${issue.detail}`)
    }
  }
}

async function selectExportEngrams(plur: Plur, opts: PacksExportOptions) {
  let engrams = await plur.list({ domain: opts.domain, scope: opts.scope, include_replaced: true })
  if (opts.tags) engrams = engrams.filter(e => e.tags && opts.tags!.some(t => e.tags.includes(t)))
  if (opts.type) engrams = engrams.filter(e => e.type === opts.type)
  return engrams
}

export async function runPacksExport(
  plur: Plur,
  name: string | undefined,
  opts: PacksExportOptions,
  flags: GlobalFlags,
): Promise<void> {
  if (!name) exit(1, EXPORT_USAGE)
  const outputDir = opts.outputDir ?? join(homedir(), 'plur-packs', name)
  const engrams = await selectExportEngrams(plur, opts)
  if (engrams.length === 0) {
    exit(1, `No engrams match the given filters. Try broader criteria or check 'plur list'.`)
  }

  const version = opts.version ?? '1.0.0'
  const result = plur.exportPack(engrams, outputDir, {
    name, version, description: opts.description, creator: opts.creator,
    license: opts.license, domain: opts.domain, tags: opts.tags, provenance: opts.provenance, scope: opts.scope,
  })

  if (shouldOutputJson(flags)) {
    outputJson({
      path: result.path, engram_count: result.engram_count, integrity: result.integrity, match_terms: result.match_terms,
      ...(result.provenance_files ? { provenance_files: result.provenance_files } : {}),
      privacy: result.privacy,
      ...(result.not_served ? { not_served: result.not_served } : {}),
      name, version,
    })
  } else {
    printExportText(name, result, flags)
  }
}
