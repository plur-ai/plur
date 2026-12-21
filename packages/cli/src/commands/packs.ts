import { createPlur, type GlobalFlags } from '../plur.js'
import { exit } from '../output.js'
import { deriveFlags, parseFlags, type FlagSpec } from '../lib/parse-flags.js'
import { runPacksList } from './packs/list.js'
import { runPacksPreview } from './packs/preview.js'
import { runPacksExport } from './packs/export.js'
import { runPacksInstall } from './packs/install.js'
import { runPacksUpdate } from './packs/update.js'
import { runPacksMigrateIntegrity, runPacksUninstall } from './packs/manage.js'

/**
 * Flags accepted across the packs subcommands.
 *
 * One spec for all of them, because the dispatcher sees `packs` and not which
 * subcommand follows. It still refuses a flag that exists nowhere here, such
 * as `packs install <dir> --dry-run`, instead of installing a pack the user
 * believed they were previewing.
 */
export const FLAG_SPEC = {
  domain: { flag: '--domain', kind: 'string' },
  scope: { flag: '--scope', kind: 'string' },
  tags: { flag: '--tags', kind: 'string' },
  type: { flag: '--type', kind: 'string' },
  output: { flag: '--output', kind: 'string' },
  description: { flag: '--description', kind: 'string' },
  creator: { flag: '--creator', kind: 'string' },
  license: { flag: '--license', kind: 'string' },
  version: { flag: '--version', kind: 'string' },
  provenance: { flag: '--provenance', kind: 'boolean' },
  noProvenance: { flag: '--no-provenance', kind: 'boolean' },
  force: { flag: '--force', kind: 'boolean' },
  yes: { flag: '--yes', kind: 'boolean' },
  acceptGlobal: { flag: '--accept-global', kind: 'boolean' },
  allowDowngrade: { flag: '--allow-downgrade', kind: 'boolean' },
  source: { flag: '--source', kind: 'string' },
} as const satisfies FlagSpec

export const { FLAGS, FLAGS_WITH_VALUES } = deriveFlags(FLAG_SPEC)

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const plur = createPlur(flags)
  const parsed = parseFlags(args, FLAG_SPEC)
  if (parsed.error) exit(1, parsed.error)
  const [subcommand, target] = parsed.positionals
  const v = parsed.values

  if (!subcommand || subcommand === 'list') {
    runPacksList(plur, flags)
    return
  }
  if (subcommand === 'preview' || subcommand === 'inspect') {
    await runPacksPreview(plur, target, v.provenance, flags)
    return
  }
  if (subcommand === 'export') {
    const provenance = v.noProvenance && v.provenance
      ? args.lastIndexOf('--provenance') > args.lastIndexOf('--no-provenance')
      : !v.noProvenance
    await runPacksExport(plur, target, {
      domain: v.domain,
      scope: v.scope,
      tags: v.tags !== undefined ? v.tags.split(',').map(t => t.trim()) : undefined,
      type: v.type,
      outputDir: v.output,
      description: v.description,
      creator: v.creator,
      license: v.license,
      version: v.version,
      provenance,
    }, flags)
    return
  }
  if (subcommand === 'install') {
    await runPacksInstall(plur, target, {
      force: v.force,
      scope: v.scope,
      acceptGlobal: v.acceptGlobal,
      allowDowngrade: v.allowDowngrade,
    }, flags)
    return
  }
  if (subcommand === 'update') {
    await runPacksUpdate(plur, target, {
      source: v.source,
      scope: v.scope,
      acceptGlobal: v.acceptGlobal,
      allowDowngrade: v.allowDowngrade,
      force: v.force,
    }, flags)
    return
  }
  if (subcommand === 'uninstall' || subcommand === 'remove') {
    runPacksUninstall(plur, target, flags)
    return
  }
  if (subcommand === 'migrate-integrity') {
    runPacksMigrateIntegrity(plur, v.yes, flags)
    return
  }

  exit(1, `Unknown packs subcommand: "${subcommand}". Use: list, preview, install, update, uninstall, export, migrate-integrity`)
}
