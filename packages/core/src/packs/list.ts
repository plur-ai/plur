import * as fs from 'fs'
import * as path from 'path'
import { loadEngrams } from '../engrams.js'
import { isTransientPackDir, loadPack, type LoadedPack } from './load.js'
import type { PackManifest } from '../schemas/pack.js'
import { INTEGRITY_V2_RE, computePackIntegrity, packIntegrityMatches } from './integrity.js'
import { type RegistryEntry, findRegistryRowIndex, isAmbiguousLegacyRow, isDirNow, loadRegistry } from './registry.js'
import { registeredPackState } from './registered.js'

/**
 * Installed-pack listing and integrity status reporting (split from packs.ts).
 */

/** What an installer has to know about every pack. Shown where packs are installed and listed. */
export const PACK_TRUST_NOTE = 'Packs are not signed: the creator, the licence and the integrity value are the pack\'s own claims, '
  + 'and anyone can type a name. The scans at install catch accidents, not a determined sender.'

/** The licence the memories state, else the one the manifest states; `mixed` when they differ. */
function contentLicense(pack: LoadedPack): string {
  const stated = new Set(pack.engrams.map(e => e.provenance?.license ?? pack.statedLicense ?? 'not stated'))
  if (stated.size > 1) return 'mixed'
  return [...stated][0] ?? pack.statedLicense ?? 'not stated'
}

export interface PackInfo {
  name: string
  path: string
  engram_count: number
  /** `license` in here is the same as {@link PackInfo.license}, not the schema's default. */
  manifest?: PackManifest
  /** From the contents: one licence, `mixed`, or `not stated`. The pack's own claim. */
  license?: string
  /** Nothing proves who made a pack; `integrity_ok` says only that it did not change since the install. */
  authenticity: 'unsigned'
  integrity?: string
  installed_at?: string
  source?: string
  target_scope?: string
  integrity_ok?: boolean
  /**
   * Explicit integrity verdict:
   *   'ok'          the pack hashes to what the registry recorded at install
   *   'modified'    the contents changed after install
   *   'unverified'  there is NO registry entry, so the question cannot be answered
   * Exists because `integrity_ok === undefined` reads as "nothing to report", while an
   * unreachable verdict often has the same cause as a failed one: tampering.
   */
  integrity_status?: 'ok' | 'modified' | 'unverified'
  /**
   * `'carried-from-v1'` when the registry's v2 baseline was carried forward
   * from a v1 row without re-verifying the pack against its source (§5.5,
   * `RegistryEntry.integrity_carried_from`). `integrity_status: 'ok'` then
   * means "unchanged since the migration", not "matches what was installed":
   * an edit v1 could not see, made before the migration, is inside the
   * baseline. Absent for a baseline written by an install or re-verified
   * against the source.
   */
  baseline?: 'carried-from-v1'
  /**
   * `true` when the only registry row for this pack is a legacy row (no
   * `dir`) that another installed directory with the same manifest name could
   * equally own. `integrity_status` is then `'unverified'`: which pack
   * the recorded value belongs to cannot be told. Reinstalling the pack gives
   * it a row of its own.
   */
  registry_ambiguous?: true
  /**
   * Why this pack could not be read, when it could not. A damaged pack is
   * listed with what is known about it rather than aborting the listing or
   * appearing as a healthy pack with 0 engrams.
   */
  load_error?: string
  /**
   * `false` when no registry row admits this directory (#2093): it is listed
   * but not loaded, recalled or projected until it is installed through the
   * scope check (`plur doctor` gives the command).
   */
  registered: boolean
}

export function listPacks(packsDir: string): PackInfo[] {
  if (!fs.existsSync(packsDir)) return []

  const registry = loadRegistry(packsDir)
  const admitted = new Set(registeredPackState(packsDir).packs.map(p => p.dir))
  // By directory first; a legacy row (no `dir`) by manifest name.
  const rowFor = (dir: string, name: string | undefined): RegistryEntry | undefined => {
    const idx = findRegistryRowIndex(registry, dir, name)
    return idx >= 0 ? registry[idx] : undefined
  }
  // A legacy row that another installed directory could equally own is not
  // this pack's baseline to verify against: comparing an untouched pack with
  // its same-name neighbour's hash would report a false `modified`. Report it
  // as unanswerable, the same verdict migration reaches.
  const ambiguous = (dir: string, name: string, reg: RegistryEntry | undefined): boolean =>
    isAmbiguousLegacyRow(packsDir, dir, name, reg, registry)

  const result: PackInfo[] = []
  for (const entry of fs.readdirSync(packsDir)) {
    if (isTransientPackDir(entry)) continue
    const packDir = path.join(packsDir, entry)
    if (!isDirNow(packDir)) continue

    try {
      const pack = loadPack(packDir)
      const matched = rowFor(entry, pack.manifest.name)
      const registryAmbiguous = ambiguous(entry, pack.manifest.name, matched)
      const reg = registryAmbiguous ? undefined : matched
      const license = contentLicense(pack)
      // Compared in the version the registry recorded: a v1 row still
      // verifies as it did (§5.5). The reported value is always v2, the
      // current form.
      const integrityOk = reg ? packIntegrityMatches(reg.integrity, packDir) : undefined
      result.push({
        name: pack.manifest.name,
        path: packDir,
        engram_count: pack.engrams.length,
        manifest: { ...pack.manifest, license },
        license,
        authenticity: 'unsigned',
        integrity: computePackIntegrity(packDir),
        installed_at: reg?.installed_at,
        source: reg?.source,
        ...(reg?.target_scope ? { target_scope: reg.target_scope } : {}),
        integrity_ok: integrityOk,
        integrity_status: reg ? (integrityOk ? 'ok' : 'modified') : 'unverified',
        ...(reg?.integrity_carried_from === 'v1' && INTEGRITY_V2_RE.test(reg.integrity)
          ? { baseline: 'carried-from-v1' as const }
          : {}),
        ...(registryAmbiguous ? { registry_ambiguous: true as const } : {}),
        registered: admitted.has(entry),
      })
    } catch (manifestErr) {
      // Per-pack fallback: the manifest would not load, so report what can
      // still be established rather than dropping the pack from the listing.
      //
      // `loadEngrams` THROWS on an unreadable corpus by design, so it is
      // guarded here too: one pack with a corrupt engrams.yaml must not abort
      // the ENTIRE listing. This branch already knows the pack is damaged.
      const engramsPath = path.join(packDir, 'engrams.yaml')
      let count = 0
      let loadError = (manifestErr as Error).message
      try {
        if (fs.existsSync(engramsPath)) count = loadEngrams(engramsPath).length
      } catch (corpusErr) {
        loadError = (corpusErr as Error).message
      }
      const reg = rowFor(entry, entry)
      result.push({
        name: entry,
        path: packDir,
        engram_count: count,
        authenticity: 'unsigned',
        installed_at: reg?.installed_at,
        source: reg?.source,
        // No manifest loaded means no hash was computed, so the integrity
        // question cannot be answered: a state to report, not to omit.
        integrity_status: 'unverified',
        load_error: loadError,
        registered: registry.some(r => r.dir === entry),
      })
    }
  }
  return result
}
