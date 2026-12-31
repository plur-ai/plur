import { scopeLockMoveRefusal } from '../scope-lock.js'
import * as fs from 'fs'
import * as path from 'path'
import { matchLegacyPackId, namespacePackEngrams, packEngramId } from '../engrams.js'
import { knownExtensionNames } from '../extensions/slots.js'
import { applyFeedbackSignal, type FeedbackSource } from '../feedback.js'
import type { Plur } from '../index.js'
import { logger } from '../logger.js'
import { RESERVED_PACK_ENTRY } from '../packs/collision.js'
import type { InstallOptions, InstallResult } from '../packs/install.js'
import { isTransientPackDir, loadPack, type LoadedPack } from '../packs/load.js'
import { guardPackRows } from '../packs/load-guard.js'
import {
  type ProjectedPackMembership,
  type ProjectionDiff,
  isPackProjected,
  projectPackEngramsIntoRows,
  projectedPackMembership,
  retirePackProjectionsFileSync,
  retirePackProjectionsInRows,
} from '../packs/projection.js'
import { findRegistryRowIndex, loadRegistry, type RegistryEntry } from '../packs/registry.js'
import { type PackAdmission, packAdmission, projectedRowRegistered, readPackRegistry, unregisteredPackDirs, warnPackRegistryOnce } from '../packs/registered.js'
import type { Engram } from '../schemas/engram.js'
import { isScopeWithin } from '../scope-util.js'

/**
 * Plur-bound pack projection, update, uninstall retirement, migration, and
 * immutable-artifact feedback handling (ADR-0007, #1023, #1024, #1026).
 */

export interface UpdatePackOptions {
  source?: string
  scope?: string
  acceptGlobal?: boolean
  allowDowngrade?: boolean
  allowModified?: boolean
  allowInjection?: boolean
  requireIntegrity?: boolean
}

export interface UpdatePackResult {
  name: string
  dir: string
  from_version?: string
  to_version?: string
  downgraded: boolean
  target_scope?: string
  added: string[]
  removed: string[]
  modified: string[]
  unchanged: string[]
  flattened_scopes: string[]
  install: InstallResult
}

export interface PackProjectionMigrationReport {
  migrated_packs: string[]
  projected_engrams: number
  skipped_packs: string[]
}

function loadGuardedPackRows(
  packsDir: string,
  dirName: string,
  allowInjection: boolean,
  extraReservedKeys?: ReadonlySet<string>,
): { packName: string; rows: Engram[] } {
  const packDir = path.join(packsDir, dirName)
  const loaded = loadPack(packDir)
  const guarded = guardPackRows(loaded.engrams, path.join(packDir, 'engrams.yaml'), {
    allowInjection,
    extraReservedKeys,
  })
  return {
    packName: loaded.manifest.name,
    rows: namespacePackEngrams(guarded, loaded.manifest.name),
  }
}

/**
 * Verify that `filePath` is a regular file (not a symlink) directly contained
 * inside `parentDir` (also not a symlink). Fails closed on any error.
 */
export function isSafeContainedFile(parentDir: string, filePath: string): boolean {
  try {
    const pStat = fs.lstatSync(parentDir)
    if (pStat.isSymbolicLink() || !pStat.isDirectory()) return false
    const fStat = fs.lstatSync(filePath)
    if (fStat.isSymbolicLink() || !fStat.isFile()) return false
    return fs.realpathSync(filePath) === path.join(fs.realpathSync(parentDir), path.basename(filePath))
  } catch {
    return false
  }
}

/**
 * Remote-only visibility rule for pack rows: global packs and packs scoped
 * within the folder's deliverable team scope are visible; local/personal and
 * foreign-tenant packs are never surfaced in a remote-only session.
 */
export function isPackRowVisibleInRemoteOnly(row: Engram, deliverableScope: string | null): boolean {
  if (row.scope === 'global') return true
  if (!deliverableScope) return false
  return isScopeWithin(row.scope, deliverableScope)
}

/** Return installed disk packs filtered for remote-only scope isolation when active. */
export function visibleInstalledPacks(plur: Plur): LoadedPack[] {
  if (plur._remoteOnly?.blocked) return []
  const packs = plur._loadInstalledPacks()
  if (!plur._remoteOnly) return packs
  const ro = plur._remoteOnly.scope
  const deliverableScope = ro && plur._isDeliverableTeamScope(ro) ? ro : null
  return packs.map(p => ({ ...p, engrams: p.engrams.filter(e => isPackRowVisibleInRemoteOnly(e, deliverableScope)) }))
}

function stampProjectedPackRow(row: Engram): Engram {
  const next: Engram = {
    ...row,
    ...(row.commitment === 'locked' ? { commitment: 'decided' as const } : {}),
  }
  const rec = next as Record<string, unknown>
  delete rec.pinned
  delete rec.pinned_tier
  delete rec.pinned_priority
  delete rec.locked_at
  delete rec.locked_reason
  return { ...next, _pack: next.pack, _projected_pack: true } as Engram
}

/**
 * Is the projected row with `id` hidden because its pack has no registry row
 * (#2093; an unreadable registry admits none)? Write paths that find a row by id
 * treat a hidden row as not found, the same as recall.
 */
export function projectedRowHidden(plur: Pick<Plur, 'paths'>, row: Engram): boolean {
  return !projectedRowAdmitted(packAdmission(plur.paths.packs), row)
}

function packDirFromStructuredData(row: Engram): string {
  const dir = (row.structured_data as Record<string, unknown> | undefined)?._pack_dir
  return typeof dir === 'string' && dir.length > 0 ? dir : ''
}

function packAllowsInjection(registry: readonly RegistryEntry[], packName: string, packDir: string): boolean {
  if (packDir) {
    return registry.some(r => r.dir === packDir && r.injection_allowed === true)
  }
  return registry.some(r => r.name === packName && r.injection_allowed === true)
}

/**
 * Is this projected row from a pack the registry lists (#2093)? A retired row
 * passes either way: it is the tombstone uninstall leaves (its pack has no row
 * any more), and a retired row is not recalled or injected.
 */
export function projectedRowAdmitted(state: PackAdmission, row: Engram): boolean {
  if (typeof row.pack !== 'string' || row.pack.length === 0) return false
  return row.status === 'retired' || projectedRowRegistered(state, row.pack, packDirFromStructuredData(row))
}

function sanitizeProjectedRowsOnRead(plur: Plur, projPath: string, rows: Engram[]): Engram[] {
  // Rows of a pack the registry does not list are hidden (#2093); an unreadable registry admits no pack.
  const state = packAdmission(plur.paths.packs)
  if (state.registry_error) warnPackRegistryOnce(state.registry_error)
  const registry = state.registry
  const validRows = rows.filter(r => projectedRowAdmitted(state, r))
  if (validRows.length === 0) return []
  const extraReservedKeys = knownExtensionNames(plur.paths.root)
  const groups = new Map<string, { packName: string; packDir: string; indices: number[]; rows: Engram[] }>()
  for (let i = 0; i < validRows.length; i++) {
    const row = validRows[i]
    const packName = row.pack as string
    const packDir = packDirFromStructuredData(row)
    const key = `${packName}::${packDir}`
    let g = groups.get(key)
    if (!g) { g = { packName, packDir, indices: [], rows: [] }; groups.set(key, g) }
    g.indices.push(i)
    g.rows.push(row)
  }
  const out = new Array<Engram>(validRows.length)
  for (const [key, g] of groups) {
    const guarded = guardPackRows(g.rows, projPath, {
      allowInjection: packAllowsInjection(registry, g.packName, g.packDir),
      extraReservedKeys,
      preserveProjectionMeta: true,
      cacheKey: key,
    })
    for (let j = 0; j < guarded.length; j++) {
      out[g.indices[j]] = stampProjectedPackRow(guarded[j])
    }
  }
  return out
}

/**
 * Dedicated store file for projected pack engrams (`~/.plur/packs/projected-engrams.yaml`).
 * Keeps BOTH the received pack artifact (`~/.plur/packs/<dir>/engrams.yaml`) AND the
 * user's personal memory file (`~/.plur/engrams.yaml`, promise PCK-3) untouched across
 * install, feedback, update, and uninstall while giving projected rows full runtime
 * lifecycle (embeddings, feedback, forget, rescope, tombstones).
 */
export function packProjectionsPath(plur: Pick<Plur, 'paths'>): string {
  return path.join(plur.paths.packs, 'projected-engrams.yaml')
}

/** Load projected pack engrams if present (skipped in remote-only mode unless `allowRemoteOnly` is set for read-only pack loading). */
export async function loadProjectedPackRows(plur: Plur, opts?: { allowRemoteOnly?: boolean }): Promise<Engram[]> {
  if (plur._remoteOnly && !opts?.allowRemoteOnly) return []
  const projPath = packProjectionsPath(plur)
  if (!fs.existsSync(projPath)) return []
  if (!isSafeContainedFile(plur.paths.packs, projPath)) {
    logger.warning('[plur:packs] refusing to read projected-engrams.yaml: must be a regular file inside packs/')
    return []
  }
  let rows: Engram[]
  try {
    rows = await plur._loadCached(projPath)
  } catch (err) {
    if (plur._remoteOnly) {
      throw new Error('[plur:packs] projected-engrams.yaml could not be read in remote-only mode')
    }
    throw err
  }
  return sanitizeProjectedRowsOnRead(plur, projPath, rows)
}

/** Load projected pack rows together with secondary stores and unprojected packs (excluding already-projected packs). */
export async function loadProjectedAndSecondary(plur: Plur): Promise<Engram[]> {
  const projected = await loadProjectedPackRows(plur)
  const excludeProjected = projectedPackMembership(projected)
  return [...projected, ...(await plur._loadSecondaryAndPacks({ excludeProjected }))]
}

/** Return projected-pack membership metadata (`ids`, `packs`, `dirs` only) from `packs/projected-engrams.yaml`. */
export async function loadProjectedPackMembership(plur: Plur): Promise<ProjectedPackMembership> {
  const rows = await loadProjectedPackRows(plur, { allowRemoteOnly: true })
  return projectedPackMembership(rows)
}

export async function projectInstalledPack(
  plur: Plur,
  result: InstallResult,
  opts?: { explicitScope?: boolean },
): Promise<ProjectionDiff | undefined> {
  if (plur._remoteOnly) return undefined
  const dirName = result.registry.dir ?? result.name
  const nowIso = plur._now().toISOString()
  const projPath = packProjectionsPath(plur)

  const diff = await plur._withStoreLock(projPath, async () => {
    const extraReservedKeys = knownExtensionNames(plur.paths.root)
    const { packName, rows: incoming } = loadGuardedPackRows(
      plur.paths.packs,
      dirName,
      result.registry.injection_allowed === true,
      extraReservedKeys,
    )
    const retireReason = result.previous_version && result.version
      ? `pack_updated:${packName}:${result.previous_version}->${result.version}`
      : `pack_updated:${packName}`
    let existing = fs.existsSync(projPath) ? await plur._storeAt(projPath).load() : []
    for (const staleDir of result.superseded ?? []) {
      existing = retirePackProjectionsInRows(existing, packName, nowIso, `pack_superseded:${staleDir}`, staleDir).rows
    }
    const projected = projectPackEngramsIntoRows(existing, packName, incoming, {
      targetScope: result.target_scope,
      nowIso,
      retireReason,
      packDir: dirName,
      explicitScope: opts?.explicitScope,
      extraReservedKeys,
    })
    if (projected.rows.length > 0 || existing.length > 0) {
      await plur._writeEngrams(projPath, projected.rows, { allowShrink: false })
    }
    return projected.diff
  })

  await plur._syncIndex()
  return diff
}

export function retireUninstalledPackSync(plur: Plur, manifestName: string | undefined, packDir?: string): number {
  if (!manifestName || plur._remoteOnly) return 0
  const projPath = packProjectionsPath(plur)
  if (!fs.existsSync(projPath)) return 0

  const nowIso = plur._now().toISOString()
  const retiredCount = retirePackProjectionsFileSync(projPath, manifestName, nowIso, packDir)

  if (retiredCount > 0) {
    plur._storeAt(projPath).invalidate?.()
    void plur._syncIndex().catch(err => {
      logger.warning(`[plur] uninstallPack index sync failed: ${(err as Error).message}`)
    })
  }
  return retiredCount
}

function resolveInstalledPackTarget(
  plur: Plur,
  name: string,
): { dir: string; manifestName: string; entry?: RegistryEntry; source?: string; fromVersion?: string } {
  const packs = plur.listPacks()
  const needle = name.toLowerCase()
  const match = packs.find(p => path.basename(p.path) === name || p.name === name)
    ?? packs.find(p => path.basename(p.path).toLowerCase() === needle || p.name.toLowerCase() === needle)
  if (!match) {
    throw new Error(`Pack not found: ${name}. Use 'plur packs list' to see installed packs.`)
  }
  const dir = path.basename(match.path)
  if (match.registered === false) {
    const hint = unregisteredPackDirs(plur.paths.packs).dirs.find(u => u.dir === dir)?.command
      ?? `plur packs install ${match.path}`
    throw new Error(
      `Pack "${match.name}" in ${match.path} is not in the pack registry, so it is not loaded and cannot be updated. `
      + `Install it through the scope check first: ${hint}`,
    )
  }
  let registry: RegistryEntry[] = []
  try { registry = loadRegistry(plur.paths.packs) } catch { /* handled by installPack */ }
  const idx = findRegistryRowIndex(registry, dir, match.name)
  const entry = idx >= 0 ? registry[idx] : undefined
  return {
    dir,
    manifestName: match.name,
    entry,
    source: entry?.source ?? match.source,
    fromVersion: match.manifest?.version ?? entry?.version,
  }
}

function buildUpdateInstallOptions(
  opts: UpdatePackOptions,
  recordedScope: string | undefined,
  targetDir?: string,
): InstallOptions {
  const effectiveScope = opts.scope ?? recordedScope
  const out: InstallOptions = { requireScope: true, explicitScope: opts.scope !== undefined }
  if (targetDir !== undefined) out.targetDir = targetDir
  if (effectiveScope !== undefined) out.scope = effectiveScope
  if (opts.acceptGlobal === true) out.acceptGlobal = true
  if (opts.allowDowngrade) out.allowDowngrade = true
  if (opts.allowModified) out.allowModified = true
  if (opts.allowInjection) out.allowInjection = true
  if (opts.requireIntegrity) out.requireIntegrity = true
  return out
}

function emptyProjectionDiff(pack: string, flattened?: string[]): ProjectionDiff {
  return { pack, added: [], removed: [], modified: [], unchanged: [], flattened_scopes: flattened ?? [] }
}

function buildUpdateResult(
  target: { manifestName: string; fromVersion?: string },
  install: InstallResult,
): UpdatePackResult {
  const diff = install.projection ?? emptyProjectionDiff(target.manifestName, install.flattened_scopes)
  const out: UpdatePackResult = {
    name: install.registry.name || target.manifestName,
    dir: install.registry.dir || install.name,
    downgraded: install.downgraded === true,
    added: diff.added,
    removed: diff.removed,
    modified: diff.modified,
    unchanged: diff.unchanged,
    flattened_scopes: diff.flattened_scopes,
    install,
  }
  if (target.fromVersion) out.from_version = target.fromVersion
  if (install.version) out.to_version = install.version
  if (install.target_scope) out.target_scope = install.target_scope
  return out
}

export async function updateInstalledPack(
  plur: Plur,
  name: string,
  opts: UpdatePackOptions = {},
): Promise<UpdatePackResult> {
  plur._assertWritable()
  plur._remoteOnlyRefuseLocalStore('Updating a pack')
  const target = resolveInstalledPackTarget(plur, name)
  const source = opts.source ?? target.source
  if (!source) {
    throw new Error(`No recorded source for pack "${target.manifestName}". Pass --source <path-or-url> to update it.`)
  }
  const options = buildUpdateInstallOptions(opts, target.entry?.target_scope, target.dir)
  // An update keeps the pack where it was installed, so a locked folder updates only packs of its own scope.
  const lockedOut = plur._scopeLock ? scopeLockMoveRefusal(plur._scopeLock, options.scope ?? 'the scopes the pack names') : null
  if (lockedOut) throw lockedOut
  const install = await plur.installPack(source, options)
  return buildUpdateResult(target, install)
}

// Re-projects installed packs that have no projected rows yet. `installed` comes from
// `_loadInstalledPacks`, which admits only packs with a registry row (#2093): a pack
// that arrived outside install (copied by hand, or via shared sync) is not projected.
function projectUnprojectedIntoRows(
  rows: Engram[],
  installed: ReturnType<Plur['_loadInstalledPacks']>,
  registry: RegistryEntry[],
  nowIso: string,
  extraReservedKeys: ReadonlySet<string>,
): { rows: Engram[]; migratedPacks: string[]; skippedPacks: string[]; projectedCount: number } {
  const membership = projectedPackMembership(rows)
  const migratedPacks: string[] = []
  const skippedPacks: string[] = []
  let projectedCount = 0
  for (const pack of installed) {
    const packName = pack.manifest.name
    if (isPackProjected(membership, packName, pack.dir)) {
      skippedPacks.push(packName)
      continue
    }
    const idx = findRegistryRowIndex(registry, pack.dir ?? packName, packName)
    const targetScope = idx >= 0 ? registry[idx].target_scope : undefined
    const projected = projectPackEngramsIntoRows(rows, packName, pack.engrams, {
      targetScope,
      nowIso,
      packDir: pack.dir,
      extraReservedKeys,
    })
    rows = projected.rows
    migratedPacks.push(packName)
    projectedCount += projected.diff.added.length
  }
  return { rows, migratedPacks, skippedPacks, projectedCount }
}

export async function migrateUnprojectedPacks(plur: Plur): Promise<PackProjectionMigrationReport> {
  plur._assertWritable()
  plur._remoteOnlyRefuseLocalStore('Migrating pack projections')
  const installed = plur._loadInstalledPacks()
  if (installed.length === 0) {
    return { migrated_packs: [], projected_engrams: 0, skipped_packs: [] }
  }
  const { registry } = readPackRegistry(plur.paths.packs)
  const nowIso = plur._now().toISOString()

  const projPath = packProjectionsPath(plur)
  const report = await plur._withStoreLock(projPath, async () => {
    const initial = fs.existsSync(projPath) ? await plur._storeAt(projPath).load() : []
    const res = projectUnprojectedIntoRows(initial, installed, registry, nowIso, knownExtensionNames(plur.paths.root))
    if (res.migratedPacks.length > 0 && res.rows.length > 0) {
      await plur._writeEngrams(projPath, res.rows, { allowShrink: false })
    }
    return { migrated_packs: res.migratedPacks, projected_engrams: res.projectedCount, skipped_packs: res.skippedPacks }
  })

  if (report.migrated_packs.length > 0) await plur._syncIndex()
  return report
}

interface ResolvedPackMatch {
  packName: string
  packDir?: string
  engram: Engram
  packEngrams: Engram[]
  targetScope?: string
}

function findPackMatchById(
  packs: ReturnType<Plur['_loadInstalledPacks']>,
  registry: RegistryEntry[],
  id: string,
): ResolvedPackMatch | null {
  for (const pack of packs) {
    const namespaced = packEngramId(id, pack.manifest.name)
    const hit = pack.engrams.find(e => e.id === id || e.id === namespaced)
    if (hit) {
      const idx = findRegistryRowIndex(registry, pack.dir ?? pack.manifest.name, pack.manifest.name)
      return {
        packName: pack.manifest.name,
        packDir: pack.dir,
        engram: hit,
        packEngrams: pack.engrams,
        targetScope: idx >= 0 ? registry[idx].target_scope : undefined,
      }
    }
  }
  const allRows = packs.flatMap(p => p.engrams.map(row => ({ row, pack: p.manifest.name })))
  const legacy = matchLegacyPackId(allRows, id)
  if (!legacy) return null
  const owner = packs.find(p => p.engrams.some(e => e.id === legacy.id))
  if (!owner) return null
  const idx = findRegistryRowIndex(registry, owner.dir ?? owner.manifest.name, owner.manifest.name)
  return {
    packName: owner.manifest.name,
    packDir: owner.dir,
    engram: legacy,
    packEngrams: owner.engrams,
    targetScope: idx >= 0 ? registry[idx].target_scope : undefined,
  }
}

async function readRawPackDir(plur: Plur, entry: string, id: string): Promise<ResolvedPackMatch | null> {
  if (entry.startsWith('.') || RESERVED_PACK_ENTRY.test(entry) || isTransientPackDir(entry)) return null
  const dirPath = path.join(plur.paths.packs, entry)
  const engramsPath = path.join(dirPath, 'engrams.yaml')
  if (!isSafeContainedFile(dirPath, engramsPath)) return null
  const rawRows = await plur._storeAt(engramsPath).load()
  const namespaced = namespacePackEngrams(
    guardPackRows(rawRows, engramsPath, { allowInjection: false, extraReservedKeys: knownExtensionNames(plur.paths.root) }),
    entry,
  )
  const hit = namespaced.find(e => e.id === id || e.id === packEngramId(id, entry))
  return hit ? { packName: entry, packDir: entry, engram: hit, packEngrams: namespaced } : null
}

async function findRawPackDirMatch(plur: Plur, id: string, registry: readonly RegistryEntry[]): Promise<ResolvedPackMatch | null> {
  if (!fs.existsSync(plur.paths.packs)) return null
  for (const entry of fs.readdirSync(plur.paths.packs)) {
    // Only a directory with its own registry row (#2093): its manifest could not be read, so a name cannot admit it.
    if (!registry.some(r => r.dir === entry)) continue
    const match = await readRawPackDir(plur, entry, id)
    if (match) return match
  }
  return null
}

function findProjectedRowIndex(rows: Engram[], id: string, resolved: ResolvedPackMatch | null): number {
  const targetId = resolved?.engram.id ?? id
  return rows.findIndex(e =>
    e.id === targetId || (typeof e.pack === 'string' && e.pack.length > 0 && packEngramId(id, e.pack) === e.id),
  )
}

async function applyFeedbackInProjectedRows(
  plur: Plur,
  projPath: string,
  id: string,
  resolved: ResolvedPackMatch | null,
  signal: 'positive' | 'negative' | 'neutral',
  nowIso: string,
  applyOpts: { source?: FeedbackSource },
  state: PackAdmission,
): Promise<boolean> {
  const day = nowIso.slice(0, 10)
  const rows = fs.existsSync(projPath) ? await plur._storeAt(projPath).load() : []
  const existingIdx = findProjectedRowIndex(rows, id, resolved)
  // A hidden row (its pack has no registry row, #2093) is not rated: not found, like on recall.
  if (existingIdx >= 0 && !projectedRowAdmitted(state, rows[existingIdx])) return false
  if (existingIdx >= 0) {
    applyFeedbackSignal(rows[existingIdx], signal, day, applyOpts)
    await plur._writeEngrams(projPath, rows)
    return true
  }
  if (!resolved) return false
  // `resolved` comes only from registered packs (#2093), see projectUnprojectedIntoRows.
  const projected = projectPackEngramsIntoRows(rows, resolved.packName, resolved.packEngrams, {
    targetScope: resolved.targetScope,
    nowIso,
    packDir: resolved.packDir,
    extraReservedKeys: knownExtensionNames(plur.paths.root),
  })
  const idx = projected.rows.findIndex(e => e.id === resolved.engram.id)
  if (idx < 0) return false
  applyFeedbackSignal(projected.rows[idx], signal, day, applyOpts)
  await plur._writeEngrams(projPath, projected.rows, { allowShrink: false })
  return true
}

/**
 * Rate a pack engram without mutating the immutable artifact under `~/.plur/packs/`.
 * Matches an existing projected row (by bare or legacy ID) or projects the full
 * unprojected pack into `~/.plur/packs/projected-engrams.yaml` with feedback applied
 * so sibling engrams never vanish and migration stays consistent.
 */
export async function feedbackPackWithoutMutatingArtifact(
  plur: Plur,
  id: string,
  signal: 'positive' | 'negative' | 'neutral',
  unreachedStores: string[],
  applyOpts: { source?: FeedbackSource },
): Promise<void> {
  plur._remoteOnlyRefuseLocalStore('Rating a pack memory')
  const nowIso = plur._now().toISOString()
  const packs = fs.existsSync(plur.paths.packs) ? plur._loadInstalledPacks() : []
  // Unreadable: no row is admitted, so nothing is found (#2093).
  const state = packAdmission(plur.paths.packs)
  const error = state.registry_error
  const resolved = error ? null : findPackMatchById(packs, state.registry, id) ?? await findRawPackDirMatch(plur, id, state.registry)
  const projPath = packProjectionsPath(plur)
  const handled = error ? false : await plur._withStoreLock(
    projPath,
    () => applyFeedbackInProjectedRows(plur, projPath, id, resolved, signal, nowIso, applyOpts, state),
  )
  if (handled) {
    await plur._syncIndex()
    return
  }
  throw new Error(
    unreachedStores.length > 0
      ? `Engram not found: ${id} — but ${unreachedStores.length} store(s) could not be reached `
        + `(${unreachedStores.join(', ')}). This is "not found where I could look", not "does not exist". `
        + `Retry, or pass scope explicitly to target a store directly.`
      : `Engram not found: ${id}`,
  )
}
