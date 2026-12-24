import * as path from 'path'
import { loadAllPacks, type LoadedPack } from './load.js'
import { loadRegistry, type RegistryEntry } from './registry.js'
import type { Engram } from '../schemas/engram.js'
import { logger } from '../logger.js'

/**
 * Which pack directories count as installed (#2093). The registry is the
 * source of truth: a directory under `packs/` is loaded only when a registry
 * row admits it. One copied in by hand, brought in by sync (`registry.yaml` is
 * not synced), or installed before the registry existed is not loaded until it
 * is installed through the global-scope check.
 */

/** A directory under `packs/` that holds a pack but has no registry row. */
export interface UnregisteredPackDir {
  dir: string
  path: string
  /** The manifest name. */
  name: string
  /** Ships at least one memory in scope `global`: installing it needs `--accept-global` or `--scope`. */
  global: boolean
  /** The command that installs it through the check. */
  command: string
}

export interface RegisteredPackState {
  /** Packs a registry row admits, as `loadAllPacks` reads them (unguarded). */
  packs: LoadedPack[]
  registry: RegistryEntry[]
  unregistered: UnregisteredPackDir[]
  /** Set when the registry exists but is unreadable: then no pack is admitted. */
  registry_error?: string
}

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
  const own = registry.find(r => r.dir === dir)
  if (own) return own
  if (name === undefined || dirsNamed !== 1) return undefined
  if (registry.some(r => r.dir !== undefined && r.name === name)) return undefined
  return registry.find(r => r.dir === undefined && r.name === name && r.ambiguous !== true)
}

/**
 * Is a projected row (from `projected-engrams.yaml`) from a pack the registry
 * lists? By its recorded directory when it has one, else by manifest name.
 */
export function projectedRowRegistered(registry: readonly RegistryEntry[], packName: string, packDir: string): boolean {
  if (packDir) {
    if (registry.some(r => r.dir === packDir)) return true
    return registry.some(r => r.dir === undefined && r.name === packName && r.ambiguous !== true)
      && !registry.some(r => r.dir !== undefined && r.name === packName)
  }
  return registry.some(r => r.name === packName)
}

function shellArg(p: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`
}

function installCommand(packPath: string, global: boolean): string {
  return global
    ? `plur packs install ${shellArg(packPath)} --accept-global   (or --scope <scope>)`
    : `plur packs install ${shellArg(packPath)}`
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

/**
 * The one place pack state is read from disk: the packs a registry row
 * admits, and the directories it does not. An unreadable registry fails
 * closed (no pack admitted, `registry_error` says why), never a folder scan.
 */
export function registeredPackState(packsDir: string): RegisteredPackState {
  const { registry, error } = readPackRegistry(packsDir)
  if (error) return { packs: [], registry: [], unregistered: [], registry_error: error }
  const all = loadAllPacks(packsDir)
  const named = new Map<string, number>()
  for (const p of all) named.set(p.manifest.name, (named.get(p.manifest.name) ?? 0) + 1)
  const packs: LoadedPack[] = []
  const unregistered: UnregisteredPackDir[] = []
  for (const pack of all) {
    const dir = pack.dir!
    if (admittingRegistryRow(registry, dir, pack.manifest.name, named.get(pack.manifest.name) ?? 0)) {
      packs.push(pack)
      continue
    }
    const packPath = path.join(packsDir, dir)
    const global = pack.engrams.some((e: Engram) => e.scope === 'global')
    unregistered.push({ dir, path: packPath, name: pack.manifest.name, global, command: installCommand(packPath, global) })
  }
  unregistered.sort((a, b) => a.dir.localeCompare(b.dir))
  return { packs, registry, unregistered }
}

/** Pack directories with no registry row, for `plur doctor` (#2093). */
export function unregisteredPackDirs(packsDir: string): { dirs: UnregisteredPackDir[]; registry_error?: string } {
  const state = registeredPackState(packsDir)
  return { dirs: state.unregistered, ...(state.registry_error ? { registry_error: state.registry_error } : {}) }
}
