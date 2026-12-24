import * as path from 'path'
import { loadPack, loadPackManifest, packFolders, type LoadedPack } from './load.js'
import { loadRegistry, type RegistryEntry } from './registry.js'
import { verifyPackIntegrity } from './integrity.js'
import type { Engram } from '../schemas/engram.js'
import { isPersonalScope } from '../scope-util.js'
import { logger } from '../logger.js'

/**
 * Which pack directories count as installed (#2093). The registry is the
 * source of truth: a directory under `packs/` is loaded only when a registry
 * row admits it. One copied in by hand, brought in by sync (`registry.yaml` is
 * not synced), or installed before the registry existed is not loaded until it
 * is installed through the global-scope check.
 *
 * Admission is decided from `registry.yaml` and the pack manifests only; a
 * pack's engrams are read only where they are used (the packs that load, and
 * doctor's report on the folders that do not).
 */

/** A directory under `packs/` that holds a pack but has no registry row. */
export interface UnregisteredPackDir {
  dir: string
  path: string
  /** The manifest name. */
  name: string
  /**
   * Ships at least one memory in a personal scope (`global`, `local`, `user:`,
   * or none, which means `global`), the scopes the install gate refuses
   * without `--accept-global` or `--scope`.
   */
  global: boolean
  /** The folder's contents against its own INTEGRITY file: `absent` when it has none. */
  integrity: 'ok' | 'absent' | 'modified'
  /** A command that installs it through the check, as it can be run. Carries `--force` when `integrity` is not `ok`. */
  command: string
  /** Why the command carries `--force`, and what to do instead. Absent when `integrity` is `ok`. */
  note?: string
}

export interface RegisteredPackState {
  /** Packs a registry row admits, as `loadAllPacks` reads them (unguarded). */
  packs: LoadedPack[]
  registry: RegistryEntry[]
  /** Filled only when asked for (`{ detail: true }`): reading them costs each folder's engrams. */
  unregistered: UnregisteredPackDir[]
  /** Set when the registry exists but is unreadable: then no pack is admitted. */
  registry_error?: string
}

const isDirRow = (r: RegistryEntry): r is RegistryEntry & { dir: string } => typeof r.dir === 'string'

/**
 * The row that admits the pack in `dir` with manifest `name`: its own (`dir`)
 * row, or a legacy name-only row that nothing else could claim. A legacy row
 * admits only when it is not marked ambiguous, no row with a `dir` carries the
 * same name, and exactly one directory on disk carries it; otherwise a copy of
 * a registered pack under another directory name would be admitted by it.
 */
export function admittingRegistryRow(
  registry: readonly RegistryEntry[],
  dir: string,
  name: string | undefined,
  dirsNamed: number,
): RegistryEntry | undefined {
  const own = registry.find(r => isDirRow(r) && r.dir === dir)
  if (own) return own
  if (name === undefined || dirsNamed !== 1) return undefined
  if (registry.some(r => isDirRow(r) && r.name === name)) return undefined
  return registry.find(r => r.dir === undefined && r.name === name && r.ambiguous !== true)
}

/**
 * Which folders and pack names the registry admits. One rule for folders and
 * projected rows: a folder is admitted by its own `dir` row (also when the
 * folder is gone or did not load: the registry says it is installed), or by a
 * legacy name-only row through `admittingRegistryRow`. The manifests are read
 * only when a legacy row or a name-only question needs them.
 */
export interface PackAdmission {
  registry: RegistryEntry[]
  /** Set when the registry exists but is unreadable: then nothing is admitted. */
  registry_error?: string
  admitsDir(dir: string): boolean
  /** A projected row that records no folder: admitted when a dir row or an admitted folder carries its pack name. */
  admitsName(name: string): boolean
  /** Every pack folder with a readable manifest, and whether it is admitted. */
  folders(): Array<{ dir: string; name: string; admitted: boolean }>
}

export function packAdmission(packsDir: string): PackAdmission {
  const { registry, error } = readPackRegistry(packsDir)
  if (error) {
    return { registry: [], registry_error: error, admitsDir: () => false, admitsName: () => false, folders: () => [] }
  }
  const dirRows = new Set(registry.filter(isDirRow).map(r => r.dir))
  const dirRowNames = new Set(registry.filter(isDirRow).map(r => r.name))
  const hasLegacy = registry.some(r => r.dir === undefined)
  let scanned: Array<{ dir: string; name: string; admitted: boolean }> | undefined
  const folders = () => {
    if (scanned) return scanned
    const read: Array<{ dir: string; name: string }> = []
    for (const dir of packFolders(packsDir)) {
      try { read.push({ dir, name: loadPackManifest(path.join(packsDir, dir)).manifest.name }) } catch { /* not loadable: not a pack here */ }
    }
    const named = new Map<string, number>()
    for (const f of read) named.set(f.name, (named.get(f.name) ?? 0) + 1)
    scanned = read.map(f => ({ ...f, admitted: admittingRegistryRow(registry, f.dir, f.name, named.get(f.name) ?? 0) !== undefined }))
    return scanned
  }
  return {
    registry,
    admitsDir: dir => dirRows.has(dir) || (hasLegacy && folders().some(f => f.admitted && f.dir === dir)),
    admitsName: name => dirRowNames.has(name) || folders().some(f => f.admitted && f.name === name),
    folders,
  }
}

/**
 * Is a projected row (from `projected-engrams.yaml`) from a pack the registry
 * lists? A row that records its folder follows that folder; a row with no
 * folder is admitted by its pack name (`PackAdmission.admitsName`).
 */
export function projectedRowRegistered(admission: PackAdmission, packName: string, packDir: string): boolean {
  return packDir ? admission.admitsDir(packDir) : admission.admitsName(packName)
}

function shellArg(p: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`
}

function installCommand(packPath: string, global: boolean, force: boolean): string {
  return `plur packs install ${shellArg(packPath)}${global ? ' --accept-global' : ''}${force ? ' --force' : ''}`
}

/**
 * `--force` (`allowModified`) skips only the integrity check: the scope gate,
 * the secret and private-row refusals and the injection scan still run. So it
 * is offered with what it skips, never on its own.
 */
function integrityNote(integrity: 'absent' | 'modified'): string {
  const why = integrity === 'absent'
    ? 'it has no integrity file, so its contents cannot be checked against what was published'
    : 'its contents no longer match its integrity file, so it changed after it was published'
  return `${why}. Reinstall it from its original source if you have it; `
    + 'install this folder as it is (--force) only if you trust its contents'
}

const warned = new Set<string>()

/** Say once per process why no pack is loaded; doctor and status report it too. */
export function warnPackRegistryOnce(error: string): void {
  if (warned.has(error)) return
  warned.add(error)
  logger.warning(`[plur:packs] no pack is loaded: ${error}`)
}

/** Read the registry; `{ error }` when it exists but is unreadable. */
export function readPackRegistry(packsDir: string): { registry: RegistryEntry[]; error?: string } {
  try {
    return { registry: loadRegistry(packsDir) }
  } catch (err) {
    return { registry: [], error: (err as Error).message.split('\n')[0] }
  }
}

function describeUnregistered(packsDir: string, dir: string): UnregisteredPackDir | undefined {
  const packPath = path.join(packsDir, dir)
  let pack: LoadedPack
  try { pack = loadPack(packPath) } catch { return undefined }
  // The same predicate as the install gate (checkPackGlobalScopeGate), so the command it suggests is accepted.
  const global = pack.engrams.some((e: Engram) => isPersonalScope(e.scope ?? 'global'))
  const integrity = verifyPackIntegrity(packPath).status
  const force = integrity !== 'ok'
  return {
    dir, path: packPath, name: pack.manifest.name, global, integrity,
    command: installCommand(packPath, global, force),
    ...(integrity !== 'ok' ? { note: integrityNote(integrity) } : {}),
  }
}

/**
 * The one place pack state is read from disk: the packs a registry row
 * admits (their engrams loaded), and, with `detail`, the directories it does
 * not. An unreadable registry fails closed (no pack admitted, `registry_error`
 * says why), never a folder scan.
 */
export function registeredPackState(packsDir: string, opts: { detail?: boolean } = {}): RegisteredPackState {
  const admission = packAdmission(packsDir)
  if (admission.registry_error) return { packs: [], registry: [], unregistered: [], registry_error: admission.registry_error }
  const packs: LoadedPack[] = []
  const unregistered: UnregisteredPackDir[] = []
  for (const f of admission.folders()) {
    if (f.admitted) {
      try {
        packs.push({ ...loadPack(path.join(packsDir, f.dir)), dir: f.dir })
      } catch (err) {
        logger.warning(`Failed to load pack ${f.dir}: ${err}`)
      }
      continue
    }
    if (!opts.detail) continue
    const d = describeUnregistered(packsDir, f.dir)
    if (d) unregistered.push(d)
  }
  unregistered.sort((a, b) => a.dir.localeCompare(b.dir))
  return { packs, registry: admission.registry, unregistered }
}

/** Pack directories with no registry row, for `plur doctor` (#2093). */
export function unregisteredPackDirs(packsDir: string): { dirs: UnregisteredPackDir[]; registry_error?: string } {
  const state = registeredPackState(packsDir, { detail: true })
  return { dirs: state.unregistered, ...(state.registry_error ? { registry_error: state.registry_error } : {}) }
}
