import * as fs from 'fs'
import yaml from 'js-yaml'
import * as path from 'path'
import { isTransientPackDir, loadEngrams, loadPack, type LoadedPack } from './engrams.js'
import { withLock } from './file-lock.js'
import { logger } from './logger.js'
import { FLAT_ARCHIVE_DIRNAME, MAX_PACK_FILE_BYTES, cleanupDownloadedPack, downloadAndExtractPack, isPackUrl } from './packs/download.js'
import { INTEGRITY_V2_RE, type IntegrityCheck, computePackIntegrity, packIntegrityMatches, verifyPackIntegrity } from './packs/integrity.js'
import { type PrivacyIssue, type PrivacyScanResult, scanPrivacy } from './packs/privacy.js'
import { type RegistryEntry, addToRegistry, findRegistryRowIndex, isAmbiguousLegacyRow, isDirNow, loadRegistry, onDiskEntryName, removeFromRegistry, setRegistrySource } from './packs/registry.js'
import { fsyncTree, normalizeStagedPack } from './packs/staging.js'
import { refuseSymlinks, scanPackFiles } from './packs/scan.js'
import { type PackProvenanceView, readPackProvenance } from './packs/provenance.js'
import type { Engram } from './schemas/engram.js'
import type { PackManifest } from './schemas/pack.js'
import { fsyncDir } from './atomic-write.js'
export { FLAT_ARCHIVE_DIRNAME, MAX_PACK_ARCHIVE_BYTES, MAX_PACK_DOWNLOAD_BYTES, PACK_DOWNLOAD_TIMEOUT_MS, cleanupDownloadedPack, downloadAndExtractPack, isPackUrl } from './packs/download.js'
export { type ExportOptions, type ExportResult, exportPack } from './packs/export.js'
export { type IntegrityCheck, PACK_INTEGRITY_V2_PARTS, type PackIntegrityMigrationAction, type PackIntegrityMigrationReport, computePackHash, computePackIntegrity, computePackIntegrityLike, migratePackIntegrity, packIntegrityMatches, shortPackIntegrity, verifyPackIntegrity } from './packs/integrity.js'
export { type PrivacyIssue, type PrivacyScanResult, containsEmail, sanitizePackEngrams, scanPrivacy } from './packs/privacy.js'
export { PackRegistryUnreadableError, type RegistryEntry } from './packs/registry.js'
export { type PackProvenanceView, readPackProvenance } from './packs/provenance.js'


export { loadAllPacks } from './engrams.js'

// `isTransientPackDir` lives in engrams.ts so `loadAllPacks` can use it
// without importing this module back; re-exported here.
export { isTransientPackDir }

// --- Preview ---

export interface PreviewResult {
  manifest: PackManifest
  engram_count: number
  engrams: Array<{ id: string; type: string; statement: string; domain?: string; tags: string[] }>
  security: PrivacyScanResult
  warnings: string[]
  /** What the pack says about where its engrams came from. */
  provenance: PackProvenanceView
  /** Whether the contents match the integrity value the pack shipped. */
  integrity: IntegrityCheck
}

/**
 * Is there anything here to preview? Decided with `lstat` and without reading,
 * BEFORE the directory is walked: `previewPack` takes a path an LLM may have
 * chosen, and walking an arbitrary directory to list its links in an error
 * message would turn "not a pack" into a directory listing of the host.
 */
function assertLooksLikeAPack(source: string): void {
  const present = (name: string) => { try { fs.lstatSync(path.join(source, name)); return true } catch { return false } }
  if (!present('SKILL.md') && !present('manifest.yaml')) {
    throw new Error(`No SKILL.md found in ${source} — a knowledge pack must ship a SKILL.md (manifest.yaml is deprecated)`)
  }
  // The manifest, the engrams and the integrity value are read whole by
  // `loadPack` and `computePackHash`, before the file scan applies its size
  // limit. A multi-gigabyte SKILL.md must be refused here, not read.
  for (const name of ['SKILL.md', 'manifest.yaml', 'engrams.yaml', 'INTEGRITY']) {
    let size = 0
    try { size = fs.lstatSync(path.join(source, name)).size } catch { continue }
    if (size > MAX_PACK_FILE_BYTES) {
      throw new Error(`[plur] refusing to read pack ${source}: ${name} is ${size} bytes, more than the ${MAX_PACK_FILE_BYTES}-byte limit for a pack file.`)
    }
  }
}

/**
 * The ids of engrams whose shipped `engrams.yaml` says `visibility: private`
 * in so many words. Read from the raw document, so the answer is what the
 * producer shipped and does not depend on how the loader fills or drops fields.
 *
 * Defensive on every axis: the file was already size-capped and refused as a
 * link by the caller, the YAML load is js-yaml's safe default, and nothing but
 * a plain object with a string `id` and the literal value counts.
 */
function declaredPrivateIds(source: string): Set<string> {
  const ids = new Set<string>()
  const file = path.join(source, 'engrams.yaml')
  if (!fs.existsSync(file)) return ids
  let raw: unknown
  try { raw = yaml.load(fs.readFileSync(file, 'utf8')) } catch { return ids }
  const list = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>).engrams
    : undefined
  if (!Array.isArray(list)) return ids
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const e = item as Record<string, unknown>
    if (e.visibility === 'private' && typeof e.id === 'string') ids.add(e.id)
  }
  return ids
}

function _previewPackDir(source: string): PreviewResult {
  if (!fs.existsSync(source)) throw new Error(`Pack source not found: ${source}`)
  assertLooksLikeAPack(source)
  // Before ANY read. `loadPack` below reads SKILL.md and engrams.yaml, and a
  // link in their place would make it read whatever the link names.
  refuseSymlinks(source, 'preview')

  const pack = loadPack(source)
  const security = scanPrivacy(pack.engrams)
  // A private engram the producer DECLARED is not the same finding as one the
  // consumer's default assigned. An absent `visibility` reads as `private`
  // (§4.4, `effectiveVisibility`), so a hand-written pack that says nothing
  // about visibility is held as private here: that is this side's
  // conservative reading, and it means only that
  // the engram will not be re-exported. `visibility: private` written INTO the
  // shipped file is the producer's own record that the engram was not cleared
  // to leave, shipped anyway; §5.6.1 step 2 refuses that, and the scan marks
  // which of the two it saw so the gate can tell them apart.
  const declaredPrivate = declaredPrivateIds(source)
  for (const issue of security.issues) {
    if (issue.type !== 'private_visibility') continue
    issue.declared = declaredPrivate.has(issue.engram_id)
    issue.detail = issue.declared
      ? 'Engram declares visibility: private — a pack must not ship it (§5.4); install is refused'
      : 'Engram has no visibility field and defaults to private here — it will not be re-exported'
  }
  // The pack ships more than engrams; scan the other files too.
  const fileIssues = scanPackFiles(source)
  if (fileIssues.length) {
    security.issues.push(...fileIssues)
    security.clean = false
  }
  // Read what the pack claims about its own origins, BEFORE anything installs.
  // The gate belongs at the boundary; afterwards it changes nothing.
  const provenance = readPackProvenance(
    source,
    pack.engrams,
    (pack.manifest.metadata as { provenance?: boolean } | undefined)?.provenance,
  )
  // Check the SHIPPED value against the contents, before anything installs.
  const integrity = verifyPackIntegrity(source)

  const warnings: string[] = []
  // Flag pinned engrams: they bypass the relevance gate (always injected).
  // Install strips these, but the preview should be honest about intent.
  const pinnedCount = pack.engrams.filter(e => (e as any).pinned === true).length
  if (pinnedCount > 0) warnings.push(`${pinnedCount} engram(s) marked pinned — these bypass relevance filters; install will strip the flag`)
  // Same for a locked commitment: it resists dedup and correction, so it hands
  // the producer a claim the recipient cannot revise. Install downgrades it;
  // the preview says so, as it does for pinned (§5.4, §5.6.1 step 3).
  const lockedCount = pack.engrams.filter(e => (e as any).commitment === 'locked').length
  if (lockedCount > 0) warnings.push(`${lockedCount} engram(s) carry commitment: locked — these resist correction; install will downgrade them to decided`)
  // Flag a declared private engram before install refuses it, so a reader is
  // told at preview rather than at the gate.
  // Counted from the issues, not the raw set: an entry the loader quarantined
  // is not an engram, installs nothing, and must not be warned about as one.
  const declaredCount = security.issues.filter(i => i.type === 'private_visibility' && i.declared === true).length
  if (declaredCount > 0) {
    warnings.push(`${declaredCount} engram(s) declare visibility: private — a pack must not ship these; install is refused`)
  }
  // Flag prompt-injection text surfaced by the privacy scan
  const injectionCount = security.issues.filter(i => i.type === 'prompt_injection').length
  if (injectionCount > 0) warnings.push(`${injectionCount} engram(s) contain prompt-injection / instruction-override text — install is blocked unless overridden`)
  // Flag engrams with global scope (could override user's own engrams)
  const globalCount = pack.engrams.filter(e => e.scope === 'global').length
  if (globalCount > 0) warnings.push(`${globalCount} engram(s) have global scope — may interact with your own engrams`)
  // Flag very high retrieval strength (unusual for fresh packs)
  const hotEngrams = pack.engrams.filter(e => e.activation.retrieval_strength > 0.9)
  if (hotEngrams.length > 0) warnings.push(`${hotEngrams.length} engram(s) have unusually high retrieval strength (>0.9)`)

  return {
    manifest: pack.manifest,
    engram_count: pack.engrams.length,
    engrams: pack.engrams.map(e => ({
      id: e.id,
      type: e.type,
      statement: e.statement,
      domain: e.domain,
      tags: e.tags ?? [],
    })),
    security,
    warnings,
    provenance,
    integrity,
  }
}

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
      return _previewPackDir(packDir)
    } finally {
      cleanupDownloadedPack(tmpRoot)
    }
  }
  return _previewPackDir(source)
}

// --- Install ---

export interface InstallResult {
  installed: number
  name: string
  /**
   * Directories of other copies of this same pack that this install removed:
   * stale copies installed beside it under a collision-suffixed name (see
   * `staleCollisionCopies`). Empty when there were none.
   */
  superseded: string[]
  conflicts: ConflictItem[]
  security: PrivacyScanResult
  registry: RegistryEntry
  /**
   * What checking the shipped integrity value found. Reported even when it
   * passed, so a caller can tell "matched" from "there was nothing to match
   * against".
   */
  integrity_check: IntegrityCheck
  /**
   * Host-overriding fields the install neutralized (ENGRAM-STANDARD-v1 §5.6.1
   * step 3), by field. Zero is reported too: an install that changed nothing
   * must be distinguishable from one that changed something and said nothing.
   */
  neutralized: NeutralizedCounts
  /**
   * Provenance-record counts for the pack (ENGRAM-STANDARD-v1 §5.6.5, profile §5.4.2),
   * reported at install because the obligation is on the consumer. Orphan records signal
   * a pack cut from a larger set. Absent when there is no `provenance/` directory —
   * "nothing to report" differs from "all zero".
   */
  provenance?: InstallProvenanceCounts
}

/** The four counts §5.6.5 requires a consumer to report about a pack's records. */
export interface InstallProvenanceCounts {
  /** Records read successfully. */
  record_count: number
  /** Engrams the pack ships, so `record_count` has something to be "against". */
  engrams_total: number
  /** Record files present but unreadable (profile §5.4.2). */
  unreadable_records: number
  /** Records naming an engram the pack does not ship. */
  orphan_records: number
  /** Engrams with no record of their own. */
  engrams_without_record: number
  /**
   * Records the consumer did not retain, because it could not check them
   * (profile §5.4.1). Reported so that "we dropped this" stays distinguishable
   * from "there was nothing here"; the file names are in `security.issues`.
   */
  not_retained: number
}

/** How many engrams a consumer changed on import, and which field (§5.6.5). */
export interface NeutralizedCounts {
  /** `pinned` removed. */
  pinned_stripped: number
  /** `commitment: locked` downgraded to `decided`, with `locked_at`/`locked_reason` removed. */
  locked_downgraded: number
}

export interface ConflictItem {
  pack_engram_id: string
  pack_statement: string
  existing_engram_id: string
  existing_statement: string
  type: 'contradiction' | 'duplicate'
}

function detectConflicts(newEngrams: Engram[], existingEngrams: Engram[]): ConflictItem[] {
  const conflicts: ConflictItem[] = []

  for (const ne of newEngrams) {
    for (const ee of existingEngrams) {
      // Exact or near-duplicate detection (same statement after normalization)
      const nNorm = ne.statement.toLowerCase().replace(/\s+/g, ' ').trim()
      const eNorm = ee.statement.toLowerCase().replace(/\s+/g, ' ').trim()

      if (nNorm === eNorm) {
        conflicts.push({
          pack_engram_id: ne.id,
          pack_statement: ne.statement.slice(0, 120),
          existing_engram_id: ee.id,
          existing_statement: ee.statement.slice(0, 120),
          type: 'duplicate',
        })
        continue
      }

      // Contradiction detection: same domain + opposite polarity signals
      if (ne.domain && ee.domain && ne.domain === ee.domain) {
        // Check for "always X" vs "never X" or "use X" vs "don't use X"
        const nHasNever = /\b(never|don't|do not|avoid|stop)\b/i.test(ne.statement)
        const eHasNever = /\b(never|don't|do not|avoid|stop)\b/i.test(ee.statement)
        const nHasAlways = /\b(always|must|should|prefer|use)\b/i.test(ne.statement)
        const eHasAlways = /\b(always|must|should|prefer|use)\b/i.test(ee.statement)

        // Opposite polarity in same domain = potential contradiction
        if ((nHasNever && eHasAlways) || (nHasAlways && eHasNever)) {
          // Check for topic overlap (shared non-trivial words)
          const nWords = new Set(nNorm.split(' ').filter(w => w.length > 4))
          const eWords = new Set(eNorm.split(' ').filter(w => w.length > 4))
          const overlap = [...nWords].filter(w => eWords.has(w))
          if (overlap.length >= 2) {
            conflicts.push({
              pack_engram_id: ne.id,
              pack_statement: ne.statement.slice(0, 120),
              existing_engram_id: ee.id,
              existing_statement: ee.statement.slice(0, 120),
              type: 'contradiction',
            })
          }
        }
      }
    }
  }

  return conflicts
}

export interface InstallOptions {
  /**
   * Override the prompt-injection block. Secrets and private-visibility engrams
   * are ALWAYS blocked regardless; there is no option for those, by design
   * (ENGRAM-STANDARD-v1 §5.6.1 step 2).
   */
  allowInjection?: boolean
  /**
   * Install even though the contents do not match the integrity value the pack
   * shipped. Off by default: a pack that changed after it was built is
   * exactly the case somebody should have to look at before proceeding.
   */
  allowModified?: boolean
  /**
   * Refuse a pack that ships no integrity file, unless `allowModified` is set:
   * without one nothing says whether it changed after it was made. The CLI,
   * the MCP server and the Claw plugin set it; a program calling the engine
   * decides for itself.
   */
  requireIntegrity?: boolean
}

function _installPackDir(
  packsDir: string,
  source: string,
  existingEngrams?: Engram[],
  opts: InstallOptions = {},
): InstallResult {
  if (!fs.existsSync(source)) throw new Error(`Pack source not found: ${source}`)

  // Preflight the registry BEFORE doing any filesystem work. The registry is
  // only WRITTEN at the end of this function, so an unreadable registry would
  // otherwise abort the install after the pack directory is already live,
  // leaving it installed but unrecorded (`integrity_status: 'unverified'`).
  loadRegistry(packsDir)

  // Security scan BEFORE copying: always runs, not opt-out
  const preview = _previewPackDir(source)

  // Does the pack still match the integrity value its author shipped?
  // Blocking is the right default. Unlike the injection scan, there is no
  // legitimate reason for a pack to differ from its own recorded hash: either
  // it was damaged in transit or somebody changed it, and both deserve a look.
  if (preview.integrity.status === 'modified' && !opts.allowModified) {
    throw new Error(
      `This pack does not match the integrity value it shipped.\n`
      + `  shipped:  ${preview.integrity.shipped}\n`
      + `  contents: ${preview.integrity.computed}\n`
      + `It has been changed since it was built. Install it only if you know why it differs.`,
    )
  }
  // No override for either of the next two, on purpose (ENGRAM-STANDARD-v1
  // §5.6.1 step 2). Both are things §5.4 forbids a producer to ship, so their
  // presence means the pack was built wrong or built to mislead, and the remedy
  // is a corrected pack, not an installer who looks away. A false positive in
  // the secret scan is fixed by editing the pack; this consumer's scan surface
  // is documented in `docs/pack-scan-surface.md` (the patterns themselves are
  // `detectSecrets` / `detectSensitive` in `secrets.ts`), as §5.6.1 asks.
  const secretIssues = preview.security.issues.filter(i => i.type === 'secret')
  if (secretIssues.length > 0) {
    const details = secretIssues.map(i => `  ${i.engram_id}: ${i.detail}`).join('\n')
    throw new Error(`Pack contains secrets — install blocked:\n${details}`)
  }
  // A private engram is somebody's memory that was never cleared to leave their
  // machine. Installing it makes the recipient hold it, and hold it under a
  // visibility that then forbids passing it on, so the leak becomes permanent
  // on this side too. Visibility is a permission boundary, not a hint.
  const privateIssues = preview.security.issues.filter(i => i.type === 'private_visibility' && i.declared === true)
  if (privateIssues.length > 0) {
    const ids = privateIssues.map(i => `  ${i.engram_id}`).join('\n')
    throw new Error(
      `Pack contains ${privateIssues.length} engram(s) that declare visibility: private — install refused:\n${ids}\n`
      + 'A private engram must not be in a pack (ENGRAM-STANDARD-v1 §5.4). Ask whoever built it to export again without them.',
    )
  }
  // A file the scan could not read cannot be installed — no override; fix the pack.
  // Narrow carve-out (provenance profile §5.4.2): an `oversize` / `read_error` file under
  // `provenance/` with the §5.3.1 record name counts as one unreadable record and must not
  // abort install. Symlinks, special files and truncated walks still block everywhere.
  // The exempted file is reported and skipped by the copy, so nothing unchecked lands.
  const isUnreadableProvenanceRecord = (i: PrivacyIssue): boolean =>
    (i.unscannable_reason === 'oversize' || i.unscannable_reason === 'read_error')
    && /^provenance\/[A-Za-z0-9._-]+\.jsonld$/.test(i.engram_id.split(path.sep).join('/'))
  const unscannable = preview.security.issues.filter(i => i.type === 'unscannable')
  const blocking = unscannable.filter(i => !isUnreadableProvenanceRecord(i))
  if (blocking.length > 0) {
    const details = blocking.map(i => `  ${i.detail}`).join('\n')
    throw new Error(`Pack contains files the security scan could not read — install blocked:\n${details}`)
  }
  // Names of the provenance records the scan could not check, so the copy below
  // leaves them behind. Normalized to forward slashes to match the copy loop.
  const unreadableProvenanceFiles = new Set(
    unscannable.filter(isUnreadableProvenanceRecord)
      .map(i => i.engram_id.split(path.sep).join('/').slice('provenance/'.length)),
  )
  // Prompt-injection text is blocked unless explicitly overridden.
  const injectionIssues = preview.security.issues.filter(i => i.type === 'prompt_injection')
  if (injectionIssues.length > 0 && !opts.allowInjection) {
    const details = injectionIssues.map(i => `  ${i.engram_id}: ${i.detail}`).join('\n')
    throw new Error(
      `Pack contains prompt-injection / instruction-override text — install blocked:\n${details}\n` +
      `Re-run with allowInjection if this is intentional (e.g. a security-knowledge pack).`,
    )
  }

  if (preview.integrity.status === 'absent' && opts.requireIntegrity && !opts.allowModified) {
    throw new Error(
      `This pack ships no integrity file, so nothing shows whether it was changed after it was made. Not installed.\n`
      + `Ask its author to export it with PLUR (plur packs export writes the file), or, if you know where it comes from, `
      + `run: plur packs install <source> --force`,
    )
  }

  // Destination name is the source basename, EXCEPT for a flat URL archive.
  // Those extract to a directory literally called `extracted`, so every flat
  // archive would install to `packs/extracted` and overwrite the previous one.
  // Only that generic name is overridden, and only with a manifest name safe
  // to use as a directory.
  const rawName = path.basename(source)
  const manifestName = preview.manifest.name?.trim()
  const safeManifestName = manifestName && /^[A-Za-z0-9._-]+$/.test(manifestName) && !/^\.+$/.test(manifestName) ? manifestName : undefined
  const preferredName = rawName === FLAT_ARCHIVE_DIRNAME && safeManifestName ? safeManifestName : rawName
  // Refuse a traversal name before any directory is inspected.
  resolveInside(packsDir, preferredName, 'install')
  // Two DIFFERENT packs downloaded into same-named folders (`a/pack`, `b/pack`)
  // must not share `packs/pack`. The basename is kept while the directory is
  // free or holds the same pack (same manifest name: a reinstall or upgrade).
  // When it holds a different pack, the manifest name is tried, then
  // `<name>-2`, `-3`, ...
  const sourceName = pickInstallDirName(packsDir, preferredName, safeManifestName, manifestName)
  // The name the directory already has, if a case-variant of it is installed
  // on a case-insensitive filesystem: the swap below then keeps that name and
  // the registry row follows the directory.
  const destDir = resolveInside(packsDir, onDiskEntryName(packsDir, sourceName), 'install')
  // Stale collision-suffixed copies of this same pack beside the one being
  // upgraded. Decided now, from the registry as it was before this install
  // rewrites the target's row; removed only after the swap succeeds.
  const obsoleteCopies = staleCollisionCopies(packsDir, path.basename(destDir), manifestName)

  // STAGE the whole install, then swap it in.
  //
  // Copying file-by-file into the live destination would let a copy error, a
  // crash, or a concurrent install leave a HYBRID of the old and new pack, with
  // an integrity hash matching neither. Everything below builds the pack in a
  // staging directory; the live directory is not touched until the content is
  // complete and sanitized.
  const staging = `${destDir}.installing-${process.pid}-${Date.now()}`
  fs.rmSync(staging, { recursive: true, force: true })
  fs.mkdirSync(staging, { recursive: true })

  // Plain files only, and checked again HERE with `lstat`, not `stat`: the
  // preview above refuses links, but this copy is the last step before bytes
  // reach the store and must not trust that the check ran. `stat().isFile()`
  // is true for a symlink to a file, so a `stat`-based copy would follow it.
  const copyPlainFile = (srcPath: string, destPath: string, label: string) => {
    const st = fs.lstatSync(srcPath)
    if (st.isSymbolicLink()) {
      throw new Error(`[plur] refusing to install pack: ${label} is a symbolic link, and a pack must ship plain files.`)
    }
    if (!st.isFile()) return
    fs.copyFileSync(srcPath, destPath)
  }
  for (const file of fs.readdirSync(source)) {
    copyPlainFile(path.join(source, file), path.join(staging, file), file)
  }

  // The provenance records travel with the pack, so a preview of the installed
  // copy does not call it damaged. Only `*.jsonld` plain files, only one level
  // deep, and only under the name the export gave them: the record for an
  // engram is found by `<id>.jsonld`, so a name that does not fit that shape is
  // not a record.
  const provSrc = path.join(source, 'provenance')
  if (fs.existsSync(provSrc) && fs.lstatSync(provSrc).isDirectory()) {
    const provDest = path.join(staging, 'provenance')
    for (const file of fs.readdirSync(provSrc)) {
      if (!/^[A-Za-z0-9._-]+\.jsonld$/.test(file)) continue
      // A record the scan could not check does not travel. The install was
      // allowed to proceed past it (profile §5.4.2: an unreadable record must
      // not abort the pack), which is only defensible while the file itself
      // stays out of the installed copy: the rule that nothing unchecked lands
      // is not relaxed, only the rule that everything must be installable.
      // It is counted as unreadable in the preview and reported at install.
      if (unreadableProvenanceFiles.has(file)) continue
      fs.mkdirSync(provDest, { recursive: true })
      copyPlainFile(path.join(provSrc, file), path.join(provDest, file), path.join('provenance', file))
    }
  }

  // `normalizeStagedPack` upgrades a deprecated manifest.yaml to SKILL.md and clamps
  // host-overriding fields (pinned / locked commitment), re-saving the copy — before
  // computePackIntegrity, so the integrity covers what is actually installed.
  // Shared with `migratePackIntegrity` so it reproduces the installed form (§5.5).
  const { upgradedManifest, engrams: newEngrams, sanitized } = normalizeStagedPack(staging, preview.manifest)
  if (upgradedManifest) {
    logger.warning(
      `installPack: pack '${preview.manifest.name}' shipped a deprecated manifest.yaml — upgraded to SKILL.md in the installed copy`,
    )
  }
  if (sanitized.changed) {
    // Each field on its own line (§5.6.5: "which field was changed"), so no
    // neutralization happens in silence.
    if (sanitized.pinnedStripped > 0) {
      logger.warning(`installPack: stripped 'pinned' from ${sanitized.pinnedStripped} engram(s) in pack '${preview.manifest.name}'`)
    }
    if (sanitized.lockedDowngraded > 0) {
      logger.warning(`installPack: downgraded 'commitment: locked' to 'decided' on ${sanitized.lockedDowngraded} engram(s) in pack '${preview.manifest.name}'`)
    }
  }
  const neutralized: NeutralizedCounts = {
    pinned_stripped: sanitized.pinnedStripped,
    locked_downgraded: sanitized.lockedDowngraded,
  }

  // Detect conflicts with existing engrams
  const conflicts = existingEngrams ? detectConflicts(newEngrams, existingEngrams) : []

  // Compute integrity over the STAGED, sanitized content: the bytes that are
  // about to become the pack. Hashing the live directory before the swap would
  // record the hash of the previous install.
  const integrity = computePackIntegrity(staging)

  // Make the staged content durable BEFORE it becomes the live pack. The
  // registry entry written afterwards IS durable, so without this a power loss
  // could leave a durable registry pointing at a pack that is missing,
  // truncated or half-copied, with the previous version already deleted.
  // Atomic-to-readers is not the same property as crash-durable.
  fsyncTree(staging)

  // Swap the staged pack in. Two renames, each atomic: the live directory is
  // moved aside and the staged one takes its place, so a reader never sees a
  // partially-copied pack. If the second rename fails, the previous install is
  // put back rather than leaving nothing there.
  const displaced = `${destDir}.replacing-${process.pid}-${Date.now()}`
  let movedAside = false
  const registryEntry: RegistryEntry & { dir: string } = {
    name: preview.manifest.name,
    dir: path.basename(destDir),
    installed_at: new Date().toISOString(),
    source: path.resolve(source),
    integrity,
    version: preview.manifest.version,
    creator: preview.manifest.creator,
    ...(opts.allowInjection && injectionIssues.length > 0 ? { injection_allowed: true as const } : {}),
  }
  // The folder's lock: a sync replaces pack files under it too. Held until the
  // new install is recorded: when that fails, the previous one is put back.
  withLock(packsDir, () => {
    let swapped = false
    try {
      if (fs.existsSync(destDir)) {
        fs.renameSync(destDir, displaced)
        movedAside = true
      }
      fs.renameSync(staging, destDir)
      swapped = true
      // The renames themselves are metadata operations on the PARENT directory;
      // without this the swap can be lost even though the contents were flushed.
      try { fsyncDir(path.dirname(destDir)) } catch { /* best-effort, as elsewhere */ }
      addToRegistry(packsDir, registryEntry)
    } catch (err) {
      try {
        if (swapped) fs.rmSync(destDir, { recursive: true, force: true })
        if (movedAside) fs.renameSync(displaced, destDir)
      } catch { /* best-effort restore */ }
      fs.rmSync(staging, { recursive: true, force: true })
      throw err
    }
  })
  fs.rmSync(displaced, { recursive: true, force: true })

  // One authoritative installation: the copies found above are removed with
  // their registry rows, each moved aside first so a reader never loads a
  // half-deleted pack. A failure is reported, not hidden; the new version is
  // already in place either way.
  const superseded: string[] = []
  for (const dir of obsoleteCopies) {
    const live = path.join(packsDir, dir)
    const aside = `${live}.replacing-${process.pid}-${Date.now()}`
    try {
      withLock(packsDir, () => fs.renameSync(live, aside))
      removeFromRegistry(packsDir, dir, manifestName)
      fs.rmSync(aside, { recursive: true, force: true })
      superseded.push(dir)
    } catch (err) {
      logger.warning(`installPack: could not remove the obsolete copy of '${manifestName}' in ${dir}: ${(err as Error).message}`)
    }
  }

  return {
    installed: newEngrams.length,
    superseded,
    name: sourceName,
    conflicts,
    security: preview.security,
    registry: registryEntry,
    integrity_check: preview.integrity,
    neutralized,
    // Carried from the preview this install already ran (§5.6.5). Only when the
    // pack actually shipped a `provenance/` directory; see the field's note on
    // why "nothing to report" is not the same as four zeros.
    provenance: preview.provenance.present
      ? {
          record_count: preview.provenance.record_count,
          engrams_total: newEngrams.length,
          unreadable_records: preview.provenance.unreadable_records,
          orphan_records: preview.provenance.orphan_records,
          engrams_without_record: preview.provenance.engrams_without_record,
          not_retained: unreadableProvenanceFiles.size,
        }
      : undefined,
  }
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
      // Overwrite the registry source with the original URL so `plur packs list`
      // shows where the pack came from, not an ephemeral /tmp path.
      result.registry.source = source
      setRegistrySource(packsDir, result.registry.dir!, source)
      return result
    } finally {
      cleanupDownloadedPack(tmpRoot)
    }
  }
  return _installPackDir(packsDir, source, existingEngrams, opts)
}

function pickInstallDirName(
  packsDir: string,
  preferred: string,
  safeManifestName: string | undefined,
  manifestName: string | undefined,
): string {
  // A directory may receive this pack when it is free, or when it already
  // holds a pack with the same manifest name. A directory whose manifest cannot
  // be read is replaced: reinstalling over a damaged copy is how it gets
  // repaired.
  const accepts = (name: string): boolean => {
    const dir = path.join(packsDir, onDiskEntryName(packsDir, name))
    if (!fs.existsSync(dir)) return true
    if (!manifestName) return true
    let installed: string | undefined
    try { installed = loadPack(dir).manifest.name?.trim() } catch { return true }
    return !installed || installed === manifestName
  }
  // A pack already installed in one of the directories THIS install could be
  // given is replaced where it is. Choosing by which directory happened to be
  // free first would let a pack once displaced into a fallback directory
  // (`bob-tips`, `x-2`) be installed a second time into the preferred one as
  // soon as that came free, leaving the old version loadable beside the new.
  // Only this install's own candidates count (preferred, manifest name,
  // `<base>-N`): two folders that happen to ship the same manifest name under
  // different basenames stay two installations (registry rows keyed by dir).
  const base = safeManifestName ?? preferred
  const numberOf = (e: string): number =>
    e.startsWith(`${base}-`) && /^[0-9]+$/.test(e.slice(base.length + 1)) ? Number(e.slice(base.length + 1)) : NaN
  const existing = installedDirsNamed(packsDir, manifestName)
  for (const want of [preferred, safeManifestName]) {
    if (!want) continue
    const hit = existing.find(e => e === onDiskEntryName(packsDir, want))
    if (hit) return hit
  }
  const fallback = existing
    .filter(e => numberOf(e) >= 2)
    .sort((a, b) => numberOf(a) - numberOf(b))[0]
  if (fallback) return fallback
  if (accepts(preferred)) return preferred
  if (safeManifestName && safeManifestName !== preferred && accepts(safeManifestName)) return safeManifestName
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`
    if (accepts(candidate)) return candidate
  }
}

/**
 * Other installed copies of the pack, left behind by a collision, that this install into
 * `target` supersedes. A same-name directory is obsolete when its registry row says it was
 * displaced from `target`, or the target's row says the target was displaced from it.
 * Always kept: a different manifest name, a copy with no `dir` row, a URL install, and a
 * copy in the directory its own source asked for (deliberate parallel installs).
 */
function staleCollisionCopies(packsDir: string, target: string, manifestName: string | undefined): string[] {
  if (!manifestName) return []
  let entries: RegistryEntry[]
  try { entries = loadRegistry(packsDir) } catch { return [] }
  const askedFor = (dir: string): string | undefined => {
    const row = entries.find(e => e.dir === dir)
    if (!row || typeof row.source !== 'string' || isPackUrl(row.source)) return undefined
    const raw = path.basename(row.source)
    const name = row.name?.trim()
    const wanted = raw === FLAT_ARCHIVE_DIRNAME && name && /^[A-Za-z0-9._-]+$/.test(name) ? name : raw
    return wanted === dir ? undefined : wanted
  }
  const targetWanted = askedFor(target)
  return installedDirsNamed(packsDir, manifestName).filter(dir =>
    dir !== target && (askedFor(dir) === target || targetWanted === dir))
}

/** Directories in `packsDir` holding a pack whose manifest name is `manifestName`, sorted. */
function installedDirsNamed(packsDir: string, manifestName: string | undefined): string[] {
  if (!manifestName || !fs.existsSync(packsDir)) return []
  return fs.readdirSync(packsDir).filter(e => {
    if (isTransientPackDir(e)) return false
    const d = path.join(packsDir, e)
    try {
      if (!fs.statSync(d).isDirectory()) return false
      return loadPack(d).manifest.name?.trim() === manifestName
    } catch { return false }
  }).sort()
}

// security audit 2026-11-06: PLUR's own entries in the packs directory are never a pack, and only a real directory is.
const RESERVED_PACK_ENTRY = /^registry\.yaml(\..*)?$/i

/**
 * Resolve `name` as a direct child of `packsDir`, or throw. The name is caller-supplied
 * (CLI and MCP uninstall); `..` would reach the PLUR root, which uninstall then `rmSync`s.
 * Containment is checked on the RESOLVED path, not by pattern-matching the name.
 */
function resolveInside(packsDir: string, name: string, op: string): string {
  if (RESERVED_PACK_ENTRY.test(name) || isTransientPackDir(name)) {
    throw new Error(`[plur] refusing to ${op} pack "${name}": that name is reserved for PLUR's own pack bookkeeping in ${packsDir}.`)
  }
  const base = path.resolve(packsDir)
  const candidate = path.resolve(base, name)
  const contained = candidate !== base && candidate.startsWith(base + path.sep)
  if (!contained || name.includes('/') || name.includes('\\')) {
    throw new Error(
      `[plur] refusing to ${op} pack "${name}": a pack name must be a single directory ` +
      `inside ${packsDir}, and this one resolves to ${candidate}.\n` +
      `Names containing path separators or ".." are rejected — they would let this operation ` +
      `read or delete outside the packs directory.`,
    )
  }
  let st: fs.Stats | undefined
  try { st = fs.lstatSync(candidate) } catch { /* absent */ }
  if (st && !st.isDirectory()) throw new Error(`[plur] refusing to ${op} pack "${name}": ${candidate} is not a pack directory.`)
  return candidate
}

// --- Uninstall ---

export interface UninstallResult {
  name: string
  /**
   * Always `true`; the literal type is the point.
   *
   * `uninstallPack` THROWS when the pack is absent, so a returned result is
   * already proof of removal. A `boolean` would imply `false` is reachable and
   * invite dead "not found" branches in callers; the literal type makes a
   * `removed === false` branch a type error.
   */
  removed: true
  engram_count: number
}

export function uninstallPack(packsDir: string, name: string): UninstallResult {
  // Find the pack: try exact name, then case-insensitive. Either way the
  // directory is addressed by the name it has ON DISK, so the registry row
  // keyed by it is found.
  resolveInside(packsDir, name, 'uninstall')
  let packDir = resolveInside(packsDir, onDiskEntryName(packsDir, name), 'uninstall')
  if (!fs.existsSync(packDir)) {
    // Try case-insensitive scan
    const entries = fs.existsSync(packsDir) ? fs.readdirSync(packsDir) : []
    const match = entries.find(e => e.toLowerCase() === name.toLowerCase())
    if (match) {
      packDir = path.join(packsDir, match)
    } else {
      throw new Error(`Pack not found: ${name}. Use 'plur packs list' to see installed packs.`)
    }
  }
  if (!fs.lstatSync(packDir).isDirectory()) {
    throw new Error(`Pack not found: ${name}. Use 'plur packs list' to see installed packs.`)
  }

  // Count engrams and get manifest name before removal
  const engramsPath = path.join(packDir, 'engrams.yaml')
  let count = 0
  // Legitimately best-effort: this number is only for the removal report, and a
  // pack whose engrams.yaml is unreadable is still removable. `loadEngrams`
  // THROWS on an unreadable file rather than returning [] (the write path
  // treats [] as "empty" and would then destroy the store), so this catch is
  // the explicit opt-in to "unknown, and that is fine here".
  try { count = loadEngrams(engramsPath).length } catch { count = 0 }
  let manifestName: string | undefined
  try { manifestName = loadPack(packDir).manifest.name } catch {}

  // Remove THIS directory's row only: by `dir`, or, for a legacy row, by
  // manifest name, and then only when no other installed directory carries the
  // same name. The directory name stands in for the manifest name when the
  // manifest cannot be read. Removing by name alone would erase the baseline of
  // every other pack sharing it.
  removeFromRegistry(packsDir, path.basename(packDir), manifestName ?? path.basename(packDir))

  // Remove recursively
  withLock(packsDir, () => fs.rmSync(packDir, { recursive: true, force: true }))

  return { name, removed: true, engram_count: count }
}

// --- List ---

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
   * equally own (two same-name packs installed before rows were keyed by
   * directory). `integrity_status` is then `'unverified'`: which pack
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
}

export function listPacks(packsDir: string): PackInfo[] {
  if (!fs.existsSync(packsDir)) return []

  const registry = loadRegistry(packsDir)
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
        integrity_ok: integrityOk,
        integrity_status: reg ? (integrityOk ? 'ok' : 'modified') : 'unverified',
        ...(reg?.integrity_carried_from === 'v1' && INTEGRITY_V2_RE.test(reg.integrity)
          ? { baseline: 'carried-from-v1' as const }
          : {}),
        ...(registryAmbiguous ? { registry_ambiguous: true as const } : {}),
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
      })
    }
  }
  return result
}
