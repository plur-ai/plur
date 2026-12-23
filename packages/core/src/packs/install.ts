import * as fs from 'fs'
import yaml from 'js-yaml'
import * as path from 'path'
import { fsyncDir } from '../atomic-write.js'
import { parseEngramEntry, resolveDuplicateIds } from '../engrams.js'
import { loadPack } from './load.js'
import { withLock } from '../file-lock.js'
import { logger } from '../logger.js'
import type { Engram } from '../schemas/engram.js'
import type { PackManifest } from '../schemas/pack.js'
import { nextTransientTag, pickInstallDirName, resolveInside, staleCollisionCopies } from './collision.js'
import { FLAT_ARCHIVE_DIRNAME, MAX_PACK_FILE_BYTES } from './download.js'
import { type IntegrityCheck, computePackIntegrity, verifyPackIntegrity } from './integrity.js'
import { type PrivacyIssue, type PrivacyScanResult, scanPrivacy } from './privacy.js'
import { type PackProvenanceView, readPackProvenance } from './provenance.js'
import { type RegistryEntry, addToRegistry, findRegistryRowIndex, loadRegistry, onDiskEntryName, removeFromRegistry } from './registry.js'
import { type ProjectionDiff, checkPackGlobalScopeGate, comparePackVersions } from './projection.js'
import { refuseSymlinks, scanPackFiles } from './scan.js'
import { fsyncTree, normalizeStagedPack } from './staging.js'

/**
 * Pack preview, security gates, conflict detection, staging, and locked
 * installation (split from packs.ts).
 */

export interface PreviewResult {
  manifest: PackManifest
  engram_count: number
  engrams: Array<{ id: string; type: string; statement: string; domain?: string; scope?: string; tags: string[] }>
  security: PrivacyScanResult
  warnings: string[]
  /** What the pack says about where its engrams came from. */
  provenance: PackProvenanceView
  /** Whether the contents match the integrity value the pack shipped. */
  integrity: IntegrityCheck
}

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
  /** Scope assigned to projected engrams when named at install time (#1024). */
  target_scope?: string
  /** Distinct author scopes flattened into `target_scope` (#1024). */
  flattened_scopes?: string[]
  /** Installed version before this install/upgrade, if the pack was already installed (#1026). */
  previous_version?: string
  /** Version of the installed pack manifest (#1026). */
  version?: string
  /** True when `allowDowngrade` was used to install an older SemVer version (#1026). */
  downgraded?: boolean
  /** Summary of changes projected into the primary store (#1023, #1026). */
  projection?: ProjectionDiff
}

/** The four counts §5.6.5 requires a consumer to report about a pack's records. */
export interface InstallProvenanceCounts {
  record_count: number
  engrams_total: number
  unreadable_records: number
  orphan_records: number
  engrams_without_record: number
  not_retained: number
}

/** How many engrams a consumer changed on import, and which field (§5.6.5). */
export interface NeutralizedCounts {
  pinned_stripped: number
  locked_downgraded: number
}

export interface ConflictItem {
  pack_engram_id: string
  pack_statement: string
  existing_engram_id: string
  existing_statement: string
  type: 'contradiction' | 'duplicate'
}

export interface InstallOptions {
  /** Target directory under `packsDir` to replace in place (used by `updatePack`). */
  targetDir?: string
  /**
   * True when the caller explicitly passed a `--scope` override (distinct from
   * `updatePack` inheriting the pack's recorded install scope).
   */
  explicitScope?: boolean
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
  /**
   * Target scope assigned to every projected engram from this pack (#1024).
   * Flattens differing author scopes and reports them in `flattened_scopes`.
   */
  scope?: string
  /**
   * Explicit override allowing personal/`global`-scoped pack engrams (#1024).
   * The only opt-out from the global-scope gate (#2070): without it, a pack
   * shipping such engrams needs a shared `scope`. For trusted callers (bundled
   * packs) or a user who said yes.
   */
  acceptGlobal?: boolean
  /**
   * @deprecated Ignored since #2070. The global-scope gate is always on; pass
   * `scope` or `acceptGlobal: true` instead. Kept so existing callers compile.
   */
  requireScope?: boolean
  /**
   * Explicit override allowing an older SemVer version to replace a newer
   * installed version (#1026).
   */
  allowDowngrade?: boolean
}

const DECLARED_PRIVATE_SYM = Symbol('declaredPrivate')
type MarkedEngram = Engram & { [DECLARED_PRIVATE_SYM]?: true }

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
 * The ids of engrams whose shipped `engrams.yaml` declares `visibility: private`
 * in so many words (always refused on install; omitted visibility installs as
 * private), aligned with duplicate-ID renaming (`resolveDuplicateIds`) so a
 * duplicate entry renamed during `loadPack` is still matched by its post-load id.
 */
export function declaredPrivateIds(source: string): Set<string> {
  const ids = new Set<string>()
  const file = path.join(source, 'engrams.yaml')
  if (!fs.existsSync(file)) return ids
  let raw: unknown
  try { raw = yaml.load(fs.readFileSync(file, 'utf8')) } catch { return ids }
  const list = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>).engrams
    : undefined
  if (!Array.isArray(list)) return ids

  const parsedValid: MarkedEngram[] = []
  const quarantinedIds: string[] = []
  for (const item of list) {
    const parsed = parseEngramEntry(item)
    if (!parsed) {
      const qid = (item as { id?: unknown } | null)?.id
      if (typeof qid === 'string') quarantinedIds.push(qid)
      continue
    }
    const isDeclared = Boolean(
      item && typeof item === 'object' && !Array.isArray(item)
      && (item as Record<string, unknown>).visibility === 'private',
    )
    if (isDeclared) {
      // Enumerable symbol survives object spread in resolveDuplicateIds while
      // staying invisible to Object.keys / canonicalJson hashing.
      Object.defineProperty(parsed, DECLARED_PRIVATE_SYM, { value: true, enumerable: true })
    }
    parsedValid.push(parsed as MarkedEngram)
  }
  const { engrams: resolved } = resolveDuplicateIds(parsedValid, quarantinedIds)
  for (const e of resolved) {
    if (e[DECLARED_PRIVATE_SYM] === true) ids.add(e.id)
  }
  return ids
}

export function previewPackDir(source: string): PreviewResult {
  if (!fs.existsSync(source)) throw new Error(`Pack source not found: ${source}`)
  assertLooksLikeAPack(source)
  // Before ANY read. `loadPack` below reads SKILL.md and engrams.yaml, and a
  // link in their place would make it read whatever the link names.
  refuseSymlinks(source, 'preview')

  const pack = loadPack(source)
  const security = scanPrivacy(pack.engrams)
  // A private engram the producer DECLARED is not the same finding as one the
  // consumer's default assigned.
  const declaredPrivate = declaredPrivateIds(source)
  for (const issue of security.issues) {
    if (issue.type !== 'private_visibility') continue
    issue.declared = declaredPrivate.has(issue.engram_id)
    issue.detail = issue.declared
      ? 'Engram declares visibility: private — a pack must not ship it (§5.4); install is refused'
      : 'Engram has no visibility field and defaults to private here — it will not be re-exported'
  }
  const fileIssues = scanPackFiles(source)
  if (fileIssues.length) {
    security.issues.push(...fileIssues)
    security.clean = false
  }
  const provenance = readPackProvenance(
    source,
    pack.engrams,
    (pack.manifest.metadata as { provenance?: boolean } | undefined)?.provenance,
  )
  const integrity = verifyPackIntegrity(source)

  const warnings: string[] = []
  // Flag pinned engrams: they bypass the relevance gate (always injected).
  const pinnedCount = pack.engrams.filter(e => e.pinned === true).length
  if (pinnedCount > 0) warnings.push(`${pinnedCount} engram(s) marked pinned — these bypass relevance filters; install will strip the flag`)
  const lockedCount = pack.engrams.filter(e => e.commitment === 'locked').length
  if (lockedCount > 0) warnings.push(`${lockedCount} engram(s) carry commitment: locked — these resist correction; install will downgrade them to decided`)
  // Flag a declared private engram before install refuses it, so a reader is told at preview.
  const declaredCount = security.issues.filter(i => i.type === 'private_visibility' && i.declared === true).length
  if (declaredCount > 0) {
    warnings.push(`${declaredCount} engram(s) declare visibility: private — a pack must not ship these; install is refused`)
  }
  const injectionCount = security.issues.filter(i => i.type === 'prompt_injection').length
  if (injectionCount > 0) warnings.push(`${injectionCount} engram(s) contain prompt-injection / instruction-override text — install is blocked unless overridden`)
  const globalCount = pack.engrams.filter(e => e.scope === 'global').length
  if (globalCount > 0) warnings.push(`${globalCount} engram(s) have global scope — may interact with your own engrams`)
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
      scope: e.scope,
      tags: e.tags ?? [],
    })),
    security,
    warnings,
    provenance,
    integrity,
  }
}

function detectConflicts(newEngrams: Engram[], existingEngrams: Engram[]): ConflictItem[] {
  const conflicts: ConflictItem[] = []
  for (const ne of newEngrams) {
    for (const ee of existingEngrams) {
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
      if (ne.domain && ee.domain && ne.domain === ee.domain) {
        // Check for "always X" vs "never X" or "use X" vs "don't use X"
        const nHasNever = /\b(never|don't|do not|avoid|stop)\b/i.test(ne.statement)
        const eHasNever = /\b(never|don't|do not|avoid|stop)\b/i.test(ee.statement)
        const nHasAlways = /\b(always|must|should|prefer|use)\b/i.test(ne.statement)
        const eHasAlways = /\b(always|must|should|prefer|use)\b/i.test(ee.statement)
        if ((nHasNever && eHasAlways) || (nHasAlways && eHasNever)) {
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

function validateInstallGates(
  preview: PreviewResult,
  opts: InstallOptions,
): { injectionIssues: PrivacyIssue[]; unreadableProvenanceFiles: Set<string> } {
  if (preview.integrity.status === 'modified' && !opts.allowModified) {
    throw new Error(
      `This pack does not match the integrity value it shipped.\n`
      + `  shipped:  ${preview.integrity.shipped}\n`
      + `  contents: ${preview.integrity.computed}\n`
      + `It has been changed since it was built. Install it only if you know why it differs.`,
    )
  }
  const secretIssues = preview.security.issues.filter(i => i.type === 'secret')
  if (secretIssues.length > 0) {
    const details = secretIssues.map(i => `  ${i.engram_id}: ${i.detail}`).join('\n')
    throw new Error(`Pack contains secrets — install blocked:\n${details}`)
  }
  // A private engram is never cleared to leave its producer; install refuses with no override.
  const privateIssues = preview.security.issues.filter(i => i.type === 'private_visibility' && i.declared === true)
  if (privateIssues.length > 0) {
    const ids = privateIssues.map(i => `  ${i.engram_id}`).join('\n')
    throw new Error(
      `Pack contains ${privateIssues.length} engram(s) that declare visibility: private — install refused:\n${ids}\n`
      + 'A private engram must not be in a pack (ENGRAM-STANDARD-v1 §5.4). Ask whoever built it to export again without them.',
    )
  }
  // Narrow carve-out (provenance profile §5.4.2): an oversize/read_error record under provenance/
  // is counted and left behind rather than aborting the pack; symlinks and other files are always refused.
  const isUnreadableProvenanceRecord = (i: PrivacyIssue): boolean =>
    (i.unscannable_reason === 'oversize' || i.unscannable_reason === 'read_error')
    && /^provenance\/[A-Za-z0-9._-]+\.jsonld$/.test(i.engram_id.split(path.sep).join('/'))
  const unscannable = preview.security.issues.filter(i => i.type === 'unscannable')
  const blocking = unscannable.filter(i => !isUnreadableProvenanceRecord(i))
  if (blocking.length > 0) {
    const details = blocking.map(i => `  ${i.detail}`).join('\n')
    throw new Error(`Pack contains files the security scan could not read — install blocked:\n${details}`)
  }
  const unreadableProvenanceFiles = new Set(
    unscannable.filter(isUnreadableProvenanceRecord)
      .map(i => i.engram_id.split(path.sep).join('/').slice('provenance/'.length)),
  )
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
  return { injectionIssues, unreadableProvenanceFiles }
}

function stagePackFiles(
  packsDir: string,
  source: string,
  preferredName: string,
  preview: PreviewResult,
  unreadableProvenanceFiles: Set<string>,
): { staging: string; newEngrams: Engram[]; neutralized: NeutralizedCounts; integrity: string } {
  const staging = path.join(packsDir, `${preferredName}.installing-${nextTransientTag()}`)
  fs.rmSync(staging, { recursive: true, force: true })
  fs.mkdirSync(staging, { recursive: true })

  // Plain files only, checked again HERE with `lstat`, not `stat`: never follow symlinks.
  const copyPlainFile = (srcPath: string, destPath: string, label: string) => {
    const st = fs.lstatSync(srcPath)
    if (st.isSymbolicLink()) {
      throw new Error(`[plur] refusing to install pack: ${label} is a symbolic link, and a pack must ship plain files.`)
    }
    if (!st.isFile()) return
    fs.copyFileSync(srcPath, destPath)
  }

  try {
    for (const file of fs.readdirSync(source)) {
      copyPlainFile(path.join(source, file), path.join(staging, file), file)
    }
    const provSrc = path.join(source, 'provenance')
    if (fs.existsSync(provSrc) && fs.lstatSync(provSrc).isDirectory()) {
      const provDest = path.join(staging, 'provenance')
      for (const file of fs.readdirSync(provSrc)) {
        if (!/^[A-Za-z0-9._-]+\.jsonld$/.test(file)) continue
        if (unreadableProvenanceFiles.has(file)) continue
        fs.mkdirSync(provDest, { recursive: true })
        copyPlainFile(path.join(provSrc, file), path.join(provDest, file), path.join('provenance', file))
      }
    }
    const { upgradedManifest, engrams: newEngrams, sanitized } = normalizeStagedPack(staging, preview.manifest)
    if (upgradedManifest) {
      logger.warning(
        `installPack: pack '${preview.manifest.name}' shipped a deprecated manifest.yaml — upgraded to SKILL.md in the installed copy`,
      )
    }
    if (sanitized.changed) {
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
    const integrity = computePackIntegrity(staging)
    fsyncTree(staging)
    return { staging, newEngrams, neutralized, integrity }
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true })
    throw err
  }
}

function checkPackVersionGate(
  registry: RegistryEntry[],
  preferredName: string,
  manifestName: string | undefined,
  candidateVersion: string | undefined,
  allowDowngrade: boolean | undefined,
): { previousVersion?: string; downgraded: boolean } {
  const idx = findRegistryRowIndex(registry, preferredName, manifestName)
  const existing = idx >= 0 ? registry[idx] : registry.find(e => manifestName && e.name === manifestName)
  if (!existing) return { downgraded: false }
  const cmp = comparePackVersions(candidateVersion, existing.version)
  if (cmp !== null && cmp < 0 && !allowDowngrade) {
    throw new Error(
      `Pack "${manifestName ?? preferredName}" version ${candidateVersion} is older than installed version ${existing.version}. `
      + 'Pass --allow-downgrade (allowDowngrade: true) to downgrade explicitly.',
    )
  }
  return { previousVersion: existing.version, downgraded: cmp !== null && cmp < 0 }
}

function commitStagedPack(
  packsDir: string,
  staging: string,
  preferredName: string,
  safeManifestName: string | undefined,
  manifestName: string | undefined,
  source: string,
  preview: PreviewResult,
  integrity: string,
  injectionAllowed: boolean,
  targetScope?: string,
): { sourceName: string; registryEntry: RegistryEntry & { dir: string }; superseded: string[] } {
  const dirsToRemove: string[] = []
  // Obsolete collision copies are always moved aside before deletion so a reader never loads a half-deleted pack.
  const superseded: string[] = []
  let resolvedSourceName = preferredName
  let registryEntry!: RegistryEntry & { dir: string }

  // Hold the packs directory lock across collision resolution, directory swap,
  // registry update, and obsolete-copy displacement so concurrent installs
  // cannot pick the same destination or race on stale-copy cleanup.
  withLock(packsDir, () => {
    loadRegistry(packsDir)
    // Two DIFFERENT packs from same-named folders never share an install directory.
    const sourceName = pickInstallDirName(packsDir, preferredName, safeManifestName, manifestName)
    resolvedSourceName = sourceName
    const destDir = resolveInside(packsDir, onDiskEntryName(packsDir, sourceName), 'install')
    const obsoleteCopies = staleCollisionCopies(packsDir, path.basename(destDir), manifestName)
    // Replacing an installed pack never shows readers a partly copied pack; a failed swap restores the previous version.
    const displaced = `${destDir}.replacing-${nextTransientTag()}`
    let movedAside = false
    let swapped = false
    registryEntry = {
      name: preview.manifest.name,
      dir: path.basename(destDir),
      installed_at: new Date().toISOString(),
      source: path.resolve(source),
      integrity,
      version: preview.manifest.version,
      creator: preview.manifest.creator,
      ...(targetScope ? { target_scope: targetScope } : {}),
      ...(injectionAllowed ? { injection_allowed: true as const } : {}),
    }
    try {
      if (fs.existsSync(destDir)) {
        fs.renameSync(destDir, displaced)
        movedAside = true
      }
      fs.renameSync(staging, destDir)
      swapped = true
      try { fsyncDir(path.dirname(destDir)) } catch { /* best-effort */ }
      addToRegistry(packsDir, registryEntry)
    } catch (err) {
      try {
        if (swapped) fs.rmSync(destDir, { recursive: true, force: true })
        if (movedAside) fs.renameSync(displaced, destDir)
      } catch { /* best-effort restore */ }
      fs.rmSync(staging, { recursive: true, force: true })
      throw err
    }
    if (movedAside) dirsToRemove.push(displaced)

    // Obsolete collision copies are moved aside and removed from the registry under the same lock.
    for (const dir of obsoleteCopies) {
      try {
        const live = resolveInside(packsDir, dir, 'install')
        const aside = `${live}.replacing-${nextTransientTag()}`
        fs.renameSync(live, aside)
        removeFromRegistry(packsDir, dir, manifestName)
        dirsToRemove.push(aside)
        superseded.push(dir)
      } catch (err) {
        logger.warning(`installPack: could not remove the obsolete copy of '${manifestName}' in ${dir}: ${(err as Error).message}`)
      }
    }
  })

  for (const staleDir of dirsToRemove) {
    fs.rmSync(staleDir, { recursive: true, force: true })
  }
  return { sourceName: resolvedSourceName, registryEntry, superseded }
}

export function _installPackDir(
  packsDir: string,
  source: string,
  existingEngrams?: Engram[],
  opts: InstallOptions = {},
): InstallResult {
  if (!fs.existsSync(source)) throw new Error(`Pack source not found: ${source}`)

  // Fast preflight before staging I/O; re-checked under the packs lock on commit.
  const preflightRegistry = loadRegistry(packsDir)

  // Security scan BEFORE copying: always runs, not opt-out.
  const preview = previewPackDir(source)
  const { injectionIssues, unreadableProvenanceFiles } = validateInstallGates(preview, opts)
  const scopeGate = checkPackGlobalScopeGate(preview.engrams, opts)

  const rawName = path.basename(source)
  const manifestName = preview.manifest.name?.trim()
  const safeManifestName = manifestName && /^[A-Za-z0-9._-]+$/.test(manifestName) && !/^\.+$/.test(manifestName) ? manifestName : undefined
  const preferredName = opts.targetDir ?? (rawName === FLAT_ARCHIVE_DIRNAME && safeManifestName ? safeManifestName : rawName)
  const versionGate = checkPackVersionGate(
    preflightRegistry, preferredName, manifestName, preview.manifest.version, opts.allowDowngrade,
  )
  // Refuse a traversal or reserved name before any directory is touched.
  resolveInside(packsDir, preferredName, 'install')

  const { staging, newEngrams, neutralized, integrity } = stagePackFiles(
    packsDir, source, preferredName, preview, unreadableProvenanceFiles,
  )
  const conflicts = existingEngrams ? detectConflicts(newEngrams, existingEngrams) : []
  const { sourceName, registryEntry, superseded } = commitStagedPack(
    packsDir, staging, preferredName, safeManifestName, manifestName, source, preview, integrity,
    Boolean(opts.allowInjection && injectionIssues.length > 0),
    scopeGate.target_scope,
  )

  return {
    installed: newEngrams.length,
    superseded,
    name: sourceName,
    conflicts,
    security: preview.security,
    registry: registryEntry,
    integrity_check: preview.integrity,
    neutralized,
    ...(scopeGate.target_scope ? { target_scope: scopeGate.target_scope } : {}),
    ...(scopeGate.flattened_scopes.length > 0 ? { flattened_scopes: scopeGate.flattened_scopes } : {}),
    ...(versionGate.previousVersion ? { previous_version: versionGate.previousVersion } : {}),
    ...(preview.manifest.version ? { version: preview.manifest.version } : {}),
    ...(versionGate.downgraded ? { downgraded: true } : {}),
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
