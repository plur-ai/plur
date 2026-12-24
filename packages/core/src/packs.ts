import * as fs from 'fs'
import * as path from 'path'
import { loadEngrams } from './engrams.js'
import { isTransientPackDir, loadPack } from './packs/load.js'
import { withLock } from './file-lock.js'
import { resolveInside } from './packs/collision.js'
import { cleanupDownloadedPack, downloadAndExtractPack, isPackUrl } from './packs/download.js'
import {
  type ConflictItem,
  type InstallOptions,
  type InstallProvenanceCounts,
  type InstallResult,
  type NeutralizedCounts,
  type PreviewResult,
  _installPackDir,
  previewPackDir,
} from './packs/install.js'
import { onDiskEntryName, removeFromRegistry, setRegistrySource } from './packs/registry.js'
import type { Engram } from './schemas/engram.js'

export { FLAT_ARCHIVE_DIRNAME, MAX_PACK_ARCHIVE_BYTES, MAX_PACK_DOWNLOAD_BYTES, PACK_DOWNLOAD_TIMEOUT_MS, cleanupDownloadedPack, downloadAndExtractPack, isPackUrl } from './packs/download.js'
export { type ExportOptions, type ExportResult, exportPack } from './packs/export.js'
export { type IntegrityCheck, PACK_INTEGRITY_V2_PARTS, type PackIntegrityMigrationAction, type PackIntegrityMigrationReport, computePackHash, computePackIntegrity, computePackIntegrityLike, migratePackIntegrity, packIntegrityMatches, shortPackIntegrity, verifyPackIntegrity } from './packs/integrity.js'
export { type PrivacyIssue, type PrivacyScanResult, containsEmail, sanitizePackEngrams, scanPrivacy } from './packs/privacy.js'
export { PackRegistryUnreadableError, type RegistryEntry } from './packs/registry.js'
export { type PackProvenanceView, readPackProvenance } from './packs/provenance.js'
export { PACK_TRUST_NOTE, type PackInfo, listPacks } from './packs/list.js'
export { type UnregisteredPackDir, unregisteredPackDirs } from './packs/registered.js'
export {
  type PackScopeGateResult,
  type ProjectedPackMembership,
  type ProjectionDiff,
  buildProjectedEngram,
  checkPackGlobalScopeGate,
  comparePackVersions,
  isPackProjected,
  projectPackEngramsIntoRows,
  projectedPackMembership,
  retirePackProjectionsInRows,
} from './packs/projection.js'
export { type ConflictItem, type InstallOptions, type InstallProvenanceCounts, type InstallResult, type NeutralizedCounts, type PreviewResult }
export { loadAllPacks } from './packs/load.js'
export { isTransientPackDir }

/**
 * Preview a pack before installing — shows manifest, engrams, and security scan.
 *
 * `source` may be a local directory path or an http/https URL pointing to a
 * `.tar.gz` archive. URL packs are downloaded to a temp directory, previewed,
 * and the temp directory is cleaned up before returning.
 */
export async function previewPack(source: string): Promise<PreviewResult> {
  if (isPackUrl(source)) {
    const { packDir, tmpRoot } = await downloadAndExtractPack(source)
    try {
      return previewPackDir(packDir)
    } finally {
      cleanupDownloadedPack(tmpRoot)
    }
  }
  return previewPackDir(source)
}

/**
 * Install a pack from a local directory path or an http/https URL.
 *
 * When `source` is a URL, the archive is downloaded to a temp directory,
 * extracted, passed through the existing security scan and install pipeline,
 * then the temp directory is removed. The registry records the original URL
 * as the source so it is visible in `plur packs list`.
 */
export async function installPack(
  packsDir: string,
  source: string,
  existingEngrams?: Engram[],
  opts: InstallOptions = {},
): Promise<InstallResult> {
  if (isPackUrl(source)) {
    const { packDir, tmpRoot } = await downloadAndExtractPack(source)
    try {
      const result = _installPackDir(packsDir, packDir, existingEngrams, opts)
      result.registry.source = source
      setRegistrySource(packsDir, result.registry.dir!, source)
      return result
    } finally {
      cleanupDownloadedPack(tmpRoot)
    }
  }
  return _installPackDir(packsDir, source, existingEngrams, opts)
}

export interface UninstallResult {
  name: string
  /**
   * Always `true`: `uninstallPack` throws when the pack is absent, so a
   * returned result is already proof of removal.
   */
  removed: true
  /** Canonical on-disk directory basename under `packsDir` that was removed. */
  dir: string
  engram_count: number
  /** Manifest name of the uninstalled pack, used to retire projected rows. */
  manifest_name?: string
  /** Count of projected primary-store rows retired via tombstone on uninstall. */
  retired_engrams?: number
}

export function uninstallPack(packsDir: string, name: string): UninstallResult {
  // Reject traversal, reserved names, NUL/control chars, and non-directories first.
  resolveInside(packsDir, name, 'uninstall')
  if (!fs.existsSync(packsDir)) {
    throw new Error(`Pack not found: ${name}. Use 'plur packs list' to see installed packs.`)
  }
  return withLock(packsDir, () => {
    let packDir = resolveInside(packsDir, onDiskEntryName(packsDir, name), 'uninstall')
    if (!fs.existsSync(packDir)) {
      const entries = fs.readdirSync(packsDir)
      const match = entries.find(e => e.toLowerCase() === name.toLowerCase())
      if (!match) {
        throw new Error(`Pack not found: ${name}. Use 'plur packs list' to see installed packs.`)
      }
      // Route case-insensitive matches through resolveInside rather than raw path.join.
      packDir = resolveInside(packsDir, match, 'uninstall')
    }
    if (!fs.lstatSync(packDir).isDirectory()) {
      throw new Error(`Pack not found: ${name}. Use 'plur packs list' to see installed packs.`)
    }

    const engramsPath = path.join(packDir, 'engrams.yaml')
    let count = 0
    try { count = loadEngrams(engramsPath).length } catch { count = 0 }
    let manifestName: string | undefined
    try { manifestName = loadPack(packDir).manifest.name } catch {}

    const dir = path.basename(packDir)
    // Remove this directory's row only, never another pack's baseline, under the same lock as rmSync.
    removeFromRegistry(packsDir, dir, manifestName ?? dir)
    fs.rmSync(packDir, { recursive: true, force: true })

    return { name, dir, removed: true, engram_count: count, ...(manifestName ? { manifest_name: manifestName } : {}) }
  })
}
