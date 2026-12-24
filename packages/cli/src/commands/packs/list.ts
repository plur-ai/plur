import { PACK_TRUST_NOTE, shortPackIntegrity, type Plur } from '@plur-ai/core'
import type { GlobalFlags } from '../../plur.js'
import { outputJson, outputText, shouldOutputJson } from '../../output.js'

export function runPacksList(plur: Plur, flags: GlobalFlags): void {
  const packs = plur.listPacks()
  if (shouldOutputJson(flags)) {
    outputJson({ packs, count: packs.length })
    return
  }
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
    // #2093: only a pack the registry admits is loaded.
    if (p.registered === false) outputText('  ⚠️  NOT LOADED — no registry entry of its own; `plur doctor` gives the command that installs it')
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
