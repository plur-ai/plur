import * as fs from 'fs'
import * as path from 'path'
import { matchLegacyPackId, namespacePackEngrams, packEngramId } from '../engrams.js'
import { applyFeedbackSignal, type FeedbackSource } from '../feedback.js'
import type { Plur } from '../index.js'
import { logger } from '../logger.js'
import type { InstallOptions, InstallResult } from '../packs/install.js'
import { loadPack } from '../packs/load.js'
import { guardPackRows } from '../packs/load-guard.js'
import {
  type ProjectionDiff,
  buildProjectedEngram,
  projectPackEngramsIntoRows,
  projectedPackMembership,
  retirePackProjectionsFileSync,
} from '../packs/projection.js'
import { findRegistryRowIndex, loadRegistry, type RegistryEntry } from '../packs/registry.js'
import type { Engram } from '../schemas/engram.js'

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

function loadGuardedPackRows(packsDir: string, dirName: string, allowInjection: boolean): { packName: string; rows: Engram[] } {
  const packDir = path.join(packsDir, dirName)
  const loaded = loadPack(packDir)
  const guarded = guardPackRows(loaded.engrams, path.join(packDir, 'engrams.yaml'), { allowInjection })
  return {
    packName: loaded.manifest.name,
    rows: namespacePackEngrams(guarded, loaded.manifest.name),
  }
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

/** Load projected pack engrams if present (returns `[]` in remote-only mode or when absent). */
export async function loadProjectedPackRows(plur: Plur): Promise<Engram[]> {
  if (plur._remoteOnly) return []
  const projPath = packProjectionsPath(plur)
  if (!fs.existsSync(projPath)) return []
  const rows = await plur._loadCached(projPath)
  return rows.map(e => (typeof e.pack === 'string' && e.pack.length > 0 ? { ...e, _pack: e.pack } as Engram : e))
}

export async function projectInstalledPack(
  plur: Plur,
  result: InstallResult,
): Promise<ProjectionDiff | undefined> {
  if (plur._remoteOnly) return undefined
  const dirName = result.registry.dir ?? result.name
  const { packName, rows: incoming } = loadGuardedPackRows(
    plur.paths.packs,
    dirName,
    result.registry.injection_allowed === true,
  )
  const retireReason = result.previous_version && result.version
    ? `pack_updated:${packName}:${result.previous_version}->${result.version}`
    : `pack_updated:${packName}`
  const nowIso = plur._now().toISOString()
  const projPath = packProjectionsPath(plur)

  const diff = await plur._withStoreLock(projPath, async () => {
    const existing = fs.existsSync(projPath) ? await plur._storeAt(projPath).load() : []
    const projected = projectPackEngramsIntoRows(existing, packName, incoming, {
      targetScope: result.target_scope,
      nowIso,
      retireReason,
    })
    if (projected.rows.length > 0 || existing.length > 0) {
      await plur._writeEngrams(projPath, projected.rows, { allowShrink: false })
    }
    return projected.diff
  })

  await plur._syncIndex()
  return diff
}

export function retireUninstalledPackSync(plur: Plur, manifestName: string | undefined): number {
  if (!manifestName || plur._remoteOnly) return 0
  const projPath = packProjectionsPath(plur)
  if (!fs.existsSync(projPath)) return 0

  const nowIso = plur._now().toISOString()
  const retiredCount = retirePackProjectionsFileSync(projPath, manifestName, nowIso)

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

function buildUpdateInstallOptions(opts: UpdatePackOptions, recordedScope: string | undefined): InstallOptions {
  const effectiveScope = opts.scope ?? recordedScope
  const acceptGlobal = opts.acceptGlobal ?? (effectiveScope === undefined)
  const out: InstallOptions = {}
  if (effectiveScope !== undefined) out.scope = effectiveScope
  if (acceptGlobal) out.acceptGlobal = true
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
  const target = resolveInstalledPackTarget(plur, name)
  const source = opts.source ?? target.source
  if (!source) {
    throw new Error(`No recorded source for pack "${target.manifestName}". Pass --source <path-or-url> to update it.`)
  }
  const install = await plur.installPack(source, buildUpdateInstallOptions(opts, target.entry?.target_scope))
  return buildUpdateResult(target, install)
}

export async function migrateUnprojectedPacks(plur: Plur): Promise<PackProjectionMigrationReport> {
  plur._assertWritable()
  plur._remoteOnlyRefuseLocalStore('Migrating pack projections')
  const installed = plur._loadInstalledPacks()
  if (installed.length === 0) {
    return { migrated_packs: [], projected_engrams: 0, skipped_packs: [] }
  }
  let registry: RegistryEntry[] = []
  try { registry = loadRegistry(plur.paths.packs) } catch { /* ignore */ }
  const nowIso = plur._now().toISOString()

  const projPath = packProjectionsPath(plur)
  const report = await plur._withStoreLock(projPath, async () => {
    let rows = fs.existsSync(projPath) ? await plur._storeAt(projPath).load() : []
    const membership = projectedPackMembership(rows)
    const migratedPacks: string[] = []
    const skippedPacks: string[] = []
    let projectedCount = 0

    for (const pack of installed) {
      const packName = pack.manifest.name
      if (membership.packs.has(packName)) {
        skippedPacks.push(packName)
        continue
      }
      const idx = findRegistryRowIndex(registry, pack.dir ?? packName, packName)
      const targetScope = idx >= 0 ? registry[idx].target_scope : undefined
      const projected = projectPackEngramsIntoRows(rows, packName, pack.engrams, { targetScope, nowIso })
      rows = projected.rows
      migratedPacks.push(packName)
      projectedCount += projected.diff.added.length
    }

    if (migratedPacks.length > 0 && rows.length > 0) {
      await plur._writeEngrams(projPath, rows, { allowShrink: false })
    }
    return { migrated_packs: migratedPacks, projected_engrams: projectedCount, skipped_packs: skippedPacks }
  })

  if (report.migrated_packs.length > 0) await plur._syncIndex()
  return report
}

function findPackMatchById(
  packs: ReturnType<Plur['_loadInstalledPacks']>,
  id: string,
): { packName: string; engram: Engram } | null {
  for (const pack of packs) {
    const namespaced = packEngramId(id, pack.manifest.name)
    const hit = pack.engrams.find(e => e.id === id || e.id === namespaced)
    if (hit) return { packName: pack.manifest.name, engram: hit }
  }
  const allRows = packs.flatMap(p => p.engrams.map(row => ({ row, pack: p.manifest.name })))
  const legacy = matchLegacyPackId(allRows, id)
  if (!legacy) return null
  const owner = packs.find(p => p.engrams.some(e => e.id === legacy.id))
  return owner ? { packName: owner.manifest.name, engram: legacy } : null
}

async function findRawPackDirMatch(
  plur: Plur,
  id: string,
): Promise<{ packName: string; engram: Engram } | null> {
  if (!fs.existsSync(plur.paths.packs)) return null
  for (const entry of fs.readdirSync(plur.paths.packs)) {
    const engramsPath = path.join(plur.paths.packs, entry, 'engrams.yaml')
    if (!fs.existsSync(engramsPath)) continue
    const rows = await plur._storeAt(engramsPath).load()
    const hit = rows.find(e => e.id === id || packEngramId(e.id, entry) === id)
    if (hit) return { packName: entry, engram: { ...hit, id: packEngramId(hit.id, entry) } }
  }
  return null
}

/**
 * Rate a pack engram without mutating the immutable artifact under `~/.plur/packs/`.
 * Matches an existing projected primary-store row (by bare or legacy ID) or projects
 * the unprojected pack row into the primary store with feedback applied.
 */
export async function feedbackPackWithoutMutatingArtifact(
  plur: Plur,
  id: string,
  signal: 'positive' | 'negative' | 'neutral',
  unreachedStores: string[],
  applyOpts: { source?: FeedbackSource },
): Promise<void> {
  const day = plur._now().toISOString().slice(0, 10)
  const packs = fs.existsSync(plur.paths.packs) ? plur._loadInstalledPacks() : []
  const resolved = findPackMatchById(packs, id) ?? await findRawPackDirMatch(plur, id)

  const projPath = packProjectionsPath(plur)
  const handled = await plur._withStoreLock(projPath, async () => {
    const rows = fs.existsSync(projPath) ? await plur._storeAt(projPath).load() : []
    const targetId = resolved?.engram.id ?? id
    const existingIdx = rows.findIndex(e =>
      e.id === targetId || (typeof e.pack === 'string' && e.pack.length > 0 && packEngramId(id, e.pack) === e.id),
    )
    if (existingIdx >= 0) {
      applyFeedbackSignal(rows[existingIdx], signal, day, applyOpts)
      await plur._writeEngrams(projPath, rows)
      return true
    }
    if (!resolved) return false
    const { row } = buildProjectedEngram(resolved.engram, resolved.packName, undefined)
    applyFeedbackSignal(row, signal, day, applyOpts)
    rows.push(row)
    await plur._writeEngrams(projPath, rows)
    return true
  })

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
