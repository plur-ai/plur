import { PACK_TRUST_NOTE, type Plur } from '@plur-ai/core'
import type { GlobalFlags } from '../../plur.js'
import { exit, outputInfo, outputJson, outputText, shouldOutputJson } from '../../output.js'

type InstallResult = Awaited<ReturnType<Plur['installPack']>>

function printInstallHeader(result: InstallResult, flags: GlobalFlags): void {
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
}

function printInstallFindings(result: InstallResult): void {
  // What the install changed on the way in (ENGRAM-STANDARD-v1 §5.6.5).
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

  // What the pack's provenance turned out to be (ENGRAM-STANDARD-v1 §5.6.5).
  const p = result.provenance
  if (p) {
    outputText('')
    outputText(`Provenance: ${p.record_count} record(s) for ${p.engrams_total} engram(s).`)
    if (p.unreadable_records > 0) outputText(`  ⚠ ${p.unreadable_records} record(s) could not be read.`)
    if (p.orphan_records > 0) outputText(`  ⚠ ${p.orphan_records} record(s) describe engrams this pack does not ship.`)
    if (p.engrams_without_record > 0) outputText(`  ⚠ ${p.engrams_without_record} engram(s) arrived with no record of their own.`)
    if (p.not_retained > 0) outputText(`  ⚠ ${p.not_retained} record(s) were not kept — the scan could not check them.`)
  }

  if (!result.security.clean) {
    const warnings = result.security.issues.filter(i => i.type !== 'secret')
    if (warnings.length > 0) {
      outputText('')
      outputText(`Security warnings (${warnings.length}):`)
      for (const w of warnings) outputText(`  ⚠ ${w.engram_id}: ${w.type} — ${w.detail}`)
    }
  }

  if (result.conflicts.length > 0) {
    outputText('')
    outputText(`Conflicts detected (${result.conflicts.length}):`)
    for (const c of result.conflicts) {
      const label = c.type === 'duplicate' ? 'DUPLICATE' : 'CONTRADICTION'
      outputText(`  [${label}] Pack: ${c.pack_engram_id} ↔ Existing: ${c.existing_engram_id}`)
      outputText(`    Pack:     ${c.pack_statement}`)
      outputText(`    Existing: ${c.existing_statement}`)
    }
    outputText('')
    outputText(`Pack was installed. Review conflicts and use 'plur forget <id>' to resolve.`)
  }
}

export async function runPacksInstall(
  plur: Plur,
  source: string | undefined,
  force: boolean,
  flags: GlobalFlags,
): Promise<void> {
  if (!source) {
    exit(1, 'Usage: plur packs install <source> [--force]\n\n'
      + '  --force  install a pack whose contents no longer match the integrity value\n'
      + '           it shipped, or that shipped none — for a pack you corrected or made\n'
      + '           yourself. It does NOT install\n'
      + '           secrets, declared-private engrams, or files the scan could not read.')
  }
  // `--force` accepts a pack whose contents no longer match its shipped hash,
  // but never overrides non-overridable §5.6.1 refusals (secrets, private rows, unreadable files).
  if (force) {
    outputText('⚠ --force: an integrity mismatch will not block this install.')
    outputText('  Secrets, declared-private engrams and unreadable files still refuse (§5.6.1 step 2).')
  }
  const result = await plur.installPack(source, { requireIntegrity: true, ...(force ? { allowModified: true } : {}) })
  if (shouldOutputJson(flags)) {
    outputJson(result)
  } else {
    printInstallHeader(result, flags)
    printInstallFindings(result)
  }
}
