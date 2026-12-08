import { join } from 'path'
import { homedir } from 'os'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, outputInfo, exit } from '../output.js'
import { PACK_TRUST_NOTE, shortPackIntegrity, type LicenseSource } from '@plur-ai/core'

/**
 * The four ways a licence can be arrived at (provenance profile §8.4), worded
 * for previews so "configured", "decided" and "never chosen" stay distinct.
 * A `Map`, not an object literal, so an inherited key like `constructor` can
 * never render function source into the terminal, even if core's gate slipped.
 */
const LICENCE_SOURCE_WORDS = new Map<LicenseSource, string>([
  ['chosen', 'chosen for the engram itself'],
  ['inheritedFromPack', 'inherited from the pack, not chosen for the engram'],
  ['configuredDefault', "the author's configured default, chosen once in advance"],
  ['schemaDefault', 'the schema default nobody chose'],
])

/**
 * Flags accepted across the packs subcommands.
 *
 * One list for all of them, because the dispatcher sees `packs` and not which
 * subcommand follows. It still refuses a flag that exists nowhere here, such
 * as `packs install <dir> --dry-run`, instead of installing a pack the user
 * believed they were previewing.
 */
export const FLAGS_WITH_VALUES = ['--domain', '--scope', '--tags', '--type', '--output', '--description', '--creator', '--license']

export const FLAGS = [
  '--domain', '--scope', '--tags', '--type', '--output', '--description',
  '--creator', '--license', '--provenance', '--no-provenance', '--force', '--yes',
]

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const plur = createPlur(flags)

  const subcommand = args[0]

  if (!subcommand || subcommand === 'list') {
    const packs = plur.listPacks()
    if (shouldOutputJson(flags)) {
      outputJson({ packs, count: packs.length })
    } else {
      if (packs.length === 0) {
        outputText('No packs installed.')
        return
      }
      for (const p of packs) {
        const version = p.manifest?.version ?? 'unknown'
        const creator = p.manifest?.creator ? ` by ${p.manifest.creator}` : ''
        const hash = p.integrity ? ` [${shortPackIntegrity(p.integrity)}]` : ''
        // 'unverified' is printed, or a pack whose integrity baseline had been
        // destroyed would look identical to one that verified clean. An
        // unanswerable integrity question is reported as loudly as a failed
        // one — the two usually have the same cause.
        const integrityFlag = p.integrity_status === 'modified'
          ? ' ⚠️  MODIFIED — contents changed since install'
          : p.registry_ambiguous
            ? ` ⚠️  UNVERIFIED — its registry row could belong to another pack named "${p.name}"; reinstall this pack to give it its own`
          : p.integrity_status === 'unverified'
            ? ' ⚠️  UNVERIFIED — no registry entry, integrity cannot be checked'
            : ''
        outputText(`${p.name} v${version}${creator} (${p.engram_count} engrams)${hash}${integrityFlag}`)
        if (p.license) outputText(`  Licence: ${p.license}`)
        if (p.installed_at) {
          const date = p.installed_at.slice(0, 10)
          const source = p.source ? ` from ${p.source}` : ''
          outputText(`  Installed: ${date}${source}`)
        }
        if (p.baseline === 'carried-from-v1') {
          // A carried baseline is not a verified v2 install, and must not read
          // like one.
          outputText('  Integrity: baseline carried from v1 — detects changes since the migration, '
            + 'not edits v1 could not see before it. Reinstall from a trusted source to verify.')
        }
      }
      outputText(`\n${PACK_TRUST_NOTE}`)
    }
    return
  }

  if (subcommand === 'preview' || subcommand === 'inspect') {
    const source = args[1]
    if (!source) {
      exit(1, 'Usage: plur packs preview <source> [--provenance]\n\n  --provenance  print the pack\'s full origin record, rather than a summary')
    }
    const preview = await plur.previewPack(source)
    // The full document is the deepest level and the largest by far. Give the
    // summary by default and the document only when somebody asks, so a routine
    // preview stays readable.
    const wantsRecord = args.includes('--provenance')
    if (shouldOutputJson(flags)) {
      outputJson(wantsRecord
        ? preview
        : { ...preview, provenance: { ...preview.provenance, pack_record: undefined } })
    } else if (wantsRecord) {
      outputText(JSON.stringify(preview.provenance.pack_record ?? { error: 'This pack carries no pack-level record.' }, null, 2))
    } else {
      outputText(`Pack: ${preview.manifest.name} v${preview.manifest.version}`)
      if (preview.manifest.creator) outputText(`Creator: ${preview.manifest.creator}`)
      if (preview.manifest.description) outputText(`Description: ${preview.manifest.description}`)
      outputText(`Engrams: ${preview.engram_count}`)
      outputText('')
      for (const e of preview.engrams) {
        const domain = e.domain ? ` [${e.domain}]` : ''
        const tags = e.tags.length > 0 ? ` {${e.tags.join(', ')}}` : ''
        outputText(`  ${e.id} (${e.type})${domain}${tags}`)
        outputText(`    ${e.statement}`)
      }
      if (!preview.security.clean) {
        outputText('')
        outputText('Security issues:')
        for (const issue of preview.security.issues) {
          outputText(`  ⚠ ${issue.engram_id}: ${issue.type} — ${issue.detail}`)
        }
      }
      if (preview.warnings.length > 0) {
        outputText('')
        outputText('Warnings:')
        for (const w of preview.warnings) {
          outputText(`  ⚠ ${w}`)
        }
      }

      // Where the contents came from, shown BEFORE anything is installed.
      // Deliberately no tick, no badge, no "verified" anywhere: nothing in a
      // pack is signed, so all of this is what the pack says about itself.
      // Whether the pack still matches the value its author shipped. Stated
      // with a verb, because "Integrity: sha256:…" says nothing about whether
      // anything was checked.
      outputText('')
      const integ = preview.integrity
      if (integ.status === 'ok') outputText('Integrity     matches the value the pack shipped')
      else if (integ.status === 'modified') outputText('Integrity     DOES NOT MATCH the value the pack shipped')
      else outputText('Integrity     the pack shipped no value to check against')
      outputText(`              ${integ.note}`)

      const prov = preview.provenance
      outputText('')
      if (!prov.present) {
        outputText('Origin: this pack does not say where its contents came from.')
      } else {
        outputText('Origin (claimed by the pack, not verified):')
        outputText(`  Records        ${prov.record_count} of ${preview.engram_count} engram(s)`)
        if (prov.asserted_by.length) {
          outputText(`  Asserted by    ${prov.asserted_by.join(', ')}`)
        } else {
          outputText('  Asserted by    nobody named')
        }
        for (const l of prov.licences) {
          const chose = l.chosen ? '' : ' (nobody chose this; it is the default)'
          outputText(`  Licence        ${l.name} — ${l.count} engram(s)${chose}`)
          // Where it came from, per the four-state field. Absent on records
          // written before the field existed, and then nothing is printed
          // rather than something guessed.
          if (l.sources.length) {
            // Never the raw value: core keeps the set closed, and if that ever
            // slipped, a stranger's string still would not reach this line.
            outputText(`                 how: ${l.sources.map(src => LICENCE_SOURCE_WORDS.get(src) ?? '(unrecognised)').join('; ')}`)
          }
        }
        for (const n of prov.notes) outputText(`  • ${n}`)
        outputText('')
        outputText(`  ${prov.verification_note}`)
      }
    }
    return
  }

  if (subcommand === 'export') {
    const name = args[1]
    if (!name) {
      exit(1, `Usage: plur packs export <name> [options]

Options:
  --domain <domain>    Filter by domain prefix (e.g. "mcp", "trading")
  --scope <scope>      Filter by scope (e.g. "global", "project:myapp")
  --tags <t1,t2>       Filter by tags (comma-separated)
  --type <type>        Filter by type (behavioral|procedural|architectural|terminological)
  --description <desc> Pack description
  --creator <name>     Creator name
  --license <spdx>     Licence for the pack as a collection. REQUIRED unless
                       provenance.default_license is set in config. Use
                       "unlicensed" to grant nothing explicitly.
  --output <dir>       Output directory (default: ~/plur-packs/<name>)
  --no-provenance      Leave out the record of where each engram came from.
                       Provenance is included by default: a pack is how engrams
                       leave your machine, which is where their origin starts
                       to matter to somebody else.`)
    }

    let domain: string | undefined
    let scope: string | undefined
    let tags: string[] | undefined
    let type: string | undefined
    let outputDir: string | undefined
    let description: string | undefined
    let creator: string | undefined
    let license: string | undefined
    let provenance = true
    let i = 2
    while (i < args.length) {
      if (args[i] === '--domain' && i + 1 < args.length) { domain = args[++i]; i++ }
      else if (args[i] === '--scope' && i + 1 < args.length) { scope = args[++i]; i++ }
      else if (args[i] === '--tags' && i + 1 < args.length) { tags = args[++i].split(',').map(t => t.trim()); i++ }
      else if (args[i] === '--type' && i + 1 < args.length) { type = args[++i]; i++ }
      else if (args[i] === '--output' && i + 1 < args.length) { outputDir = args[++i]; i++ }
      else if (args[i] === '--description' && i + 1 < args.length) { description = args[++i]; i++ }
      else if (args[i] === '--creator' && i + 1 < args.length) { creator = args[++i]; i++ }
      else if (args[i] === '--license' && i + 1 < args.length) { license = args[++i]; i++ }
      else if (args[i] === '--no-provenance') { provenance = false; i++ }
      // Accepted so an existing script that asks for it explicitly still works.
      else if (args[i] === '--provenance') { provenance = true; i++ }
      else { i++ }
    }

    // Default output to ~/plur-packs/<name> (visible, easy to access)
    if (!outputDir) {
      outputDir = join(homedir(), 'plur-packs', name)
    }

    // Filter engrams thematically
    let engrams = await plur.list({ domain, scope, include_replaced: true })

    // Additional filters not supported by list()
    if (tags) {
      engrams = engrams.filter(e =>
        e.tags && tags!.some(t => e.tags.includes(t))
      )
    }
    if (type) {
      engrams = engrams.filter(e => e.type === type)
    }

    if (engrams.length === 0) {
      exit(1, `No engrams match the given filters. Try broader criteria or check 'plur list'.`)
    }

    const result = plur.exportPack(engrams, outputDir, {
      name,
      version: '1.0.0',
      description,
      creator,
      license,
      provenance,
      scope,
    })

    if (shouldOutputJson(flags)) {
      outputJson({
        path: result.path,
        engram_count: result.engram_count,
        integrity: result.integrity,
        match_terms: result.match_terms,
        ...(result.provenance_files ? { provenance_files: result.provenance_files } : {}),
        privacy: result.privacy,
        ...(result.not_served ? { not_served: result.not_served } : {}),
        name,
      })
    } else {
      // Export confirmation → suppressed by --quiet; the privacy findings
      // below (blocked/warned engrams) stay loud — the pack differs from
      // what was requested.
      outputInfo(`Exported pack "${name}":`, flags)
      outputInfo(`  Engrams:    ${result.engram_count}`, flags)
      outputInfo(`  Path:       ${result.path}`, flags)
      outputInfo(`  Integrity:  ${result.integrity}`, flags)
      outputInfo(`  Match terms: ${result.match_terms.join(', ') || '(none)'}`, flags)

      if (result.not_served) {
        outputText(``)
        outputText(`  Left out (${result.not_served.length}; a pack carries no draft, replaced, forgotten or expired memory):`)
        for (const left of result.not_served) outputText(`    ${left.engram_id}: ${left.reason}`)
      }

      if (!result.privacy.clean) {
        const blocked = result.privacy.issues.filter(i => i.type === 'secret' || i.type === 'private_visibility')
        const warnings = result.privacy.issues.filter(i => i.type !== 'secret' && i.type !== 'private_visibility')
        if (blocked.length > 0) {
          outputText(``)
          outputText(`  Blocked (${blocked.length} engrams excluded):`)
          for (const issue of blocked) {
            outputText(`    ${issue.engram_id}: ${issue.type} — ${issue.detail}`)
          }
        }
        if (warnings.length > 0) {
          outputText(``)
          outputText(`  Warnings (included but review recommended):`)
          for (const issue of warnings) {
            outputText(`    ${issue.engram_id}: ${issue.type} — ${issue.detail}`)
          }
        }
      }
    }
    return
  }

  if (subcommand === 'install') {
    const source = args[1]
    if (!source) {
      exit(1, 'Usage: plur packs install <source> [--force]\n\n'
        + '  --force  install a pack whose contents no longer match the integrity value\n'
        + '           it shipped, or that shipped none — for a pack you corrected or made\n'
        + '           yourself. It does NOT install\n'
        + '           secrets, declared-private engrams, or files the scan could not read.')
    }
    // `--force` does the one thing an override may do here: accept a pack
    // whose contents no longer match the integrity value it shipped. The
    // standard's remedy for a false-positive secret scan (§5.6.1 step 2) is
    // "edit the pack" — and editing a pack moves its hash, so without this the
    // remedy would be unreachable.
    //
    // It deliberately does NOT reach the three refusals §5.6.1 makes
    // non-overridable: a secret, a declared-private engram, and a file the scan
    // could not read still refuse with or without it. Overriding an integrity
    // mismatch says "I know why these bytes differ"; the others say "install
    // something I could not check", which is a different sentence.
    const force = args.includes('--force')
    if (force) {
      outputText('⚠ --force: an integrity mismatch will not block this install.')
      outputText('  Secrets, declared-private engrams and unreadable files still refuse (§5.6.1 step 2).')
    }
    const result = await plur.installPack(source, { requireIntegrity: true, ...(force ? { allowModified: true } : {}) })
    if (shouldOutputJson(flags)) {
      outputJson(result)
    } else {
      // Install confirmation → suppressed by --quiet; security warnings and
      // conflicts below stay loud.
      outputInfo(`Installed pack "${result.name}": ${result.installed} engrams`, flags)
      // Say what was CHECKED, with a verb. A bare "Integrity: sha256:…" reads
      // as certification of the pack; the caveat must reach text output too,
      // not only the piped JSON.
      const check = result.integrity_check
      if (check) {
        const verdict = check.status === 'ok'
          ? 'matches the value the pack shipped'
          : check.status === 'modified'
            ? 'DOES NOT MATCH the value the pack shipped'
            : 'not checked — the pack shipped no value'
        outputInfo(`  Integrity: ${verdict}`, flags)
        outputInfo(`             ${check.computed}`, flags)
        outputInfo(`  ${check.note}`, flags)
      } else if (result.registry) {
        outputInfo(`  Integrity (computed): ${result.registry.integrity}`, flags)
      }
      // Not a confirmation, so --quiet keeps it.
      outputText(PACK_TRUST_NOTE)

      // What the install changed on the way in (ENGRAM-STANDARD-v1 §5.6.5).
      // Loud, like the security warnings: a pack that was altered silently is
      // indistinguishable from one that was not altered at all, and the
      // fields in question decide whose judgement governs this store.
      const n = result.neutralized
      if (n && (n.pinned_stripped > 0 || n.locked_downgraded > 0)) {
        outputText('')
        outputText('Neutralized on import (the pack carried fields that override how this store behaves):')
        if (n.pinned_stripped > 0) {
          outputText(`  ⚠ pinned removed from ${n.pinned_stripped} engram(s) — they would have been injected unconditionally`)
        }
        if (n.locked_downgraded > 0) {
          outputText(`  ⚠ commitment: locked downgraded to decided on ${n.locked_downgraded} engram(s) — they would have resisted correction`)
        }
      }

      // What the pack's provenance turned out to be (ENGRAM-STANDARD-v1
      // §5.6.5), from the preview this install already runs, so an installer
      // who did not run `plur packs preview` still sees it — including an
      // orphan record, which means the pack was cut from a larger set than the
      // one being handed over. Loud, not suppressed by --quiet: it is a
      // finding about what arrived, not a confirmation that it worked.
      const p = result.provenance
      if (p) {
        outputText('')
        outputText(`Provenance: ${p.record_count} record(s) for ${p.engrams_total} engram(s).`)
        if (p.unreadable_records > 0) {
          outputText(`  ⚠ ${p.unreadable_records} record(s) could not be read.`)
        }
        if (p.orphan_records > 0) {
          outputText(`  ⚠ ${p.orphan_records} record(s) describe engrams this pack does not ship.`)
        }
        if (p.engrams_without_record > 0) {
          outputText(`  ⚠ ${p.engrams_without_record} engram(s) arrived with no record of their own.`)
        }
        if (p.not_retained > 0) {
          outputText(`  ⚠ ${p.not_retained} record(s) were not kept — the scan could not check them.`)
        }
      }

      if (!result.security.clean) {
        const warnings = result.security.issues.filter(i => i.type !== 'secret')
        if (warnings.length > 0) {
          outputText(``)
          outputText(`Security warnings (${warnings.length}):`)
          for (const w of warnings) {
            outputText(`  ⚠ ${w.engram_id}: ${w.type} — ${w.detail}`)
          }
        }
      }

      if (result.conflicts.length > 0) {
        outputText(``)
        outputText(`Conflicts detected (${result.conflicts.length}):`)
        for (const c of result.conflicts) {
          const label = c.type === 'duplicate' ? 'DUPLICATE' : 'CONTRADICTION'
          outputText(`  [${label}] Pack: ${c.pack_engram_id} ↔ Existing: ${c.existing_engram_id}`)
          outputText(`    Pack:     ${c.pack_statement}`)
          outputText(`    Existing: ${c.existing_statement}`)
        }
        outputText(``)
        outputText(`Pack was installed. Review conflicts and use 'plur forget <id>' to resolve.`)
      }
    }
    return
  }

  if (subcommand === 'uninstall' || subcommand === 'remove') {
    const name = args[1]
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
    return
  }

  if (subcommand === 'migrate-integrity') {
    // Re-baseline installed packs' registry integrity from v1 to sha256:v2:
    // (ENGRAM-STANDARD-v1 §5.5). A DRY RUN unless --yes is given: the flag
    // list is shared by every packs subcommand, and a mistyped flag must never
    // turn a report into a write.
    const apply = args.includes('--yes')
    const report = plur.migratePackIntegrity({ dryRun: !apply })
    if (shouldOutputJson(flags)) {
      outputJson(report)
    } else {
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
    return
  }

  exit(1, `Unknown packs subcommand: "${subcommand}". Use: list, preview, install, uninstall, export, migrate-integrity`)
}
