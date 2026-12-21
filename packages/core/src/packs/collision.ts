import * as fs from 'fs'
import * as path from 'path'
import { isTransientPackDir, loadPack } from './load.js'
import { FLAT_ARCHIVE_DIRNAME, isPackUrl } from './download.js'
import { type RegistryEntry, loadRegistry, onDiskEntryName } from './registry.js'

/**
 * Pack directory naming, containment checks, and collision resolution
 * (split from packs.ts).
 */

// PLUR's own entries in the packs directory are never a pack, and only a real directory is.
export const RESERVED_PACK_ENTRY = /^(registry|projected-engrams)\.yaml(\..*)?$/i

let transientSeq = 0

/** Unique digits-only tag (`<pid>-<ms><seq>`) matching `isTransientPackDir`. */
export function nextTransientTag(): string {
  transientSeq = (transientSeq + 1) % 1000
  return `${process.pid}-${Date.now()}${String(transientSeq).padStart(3, '0')}`
}

/**
 * Resolve `name` as a direct child of `packsDir`, or throw. The name is caller-supplied
 * (CLI and MCP uninstall); `..` would reach the PLUR root, which uninstall then `rmSync`s.
 * Containment is checked on the RESOLVED path, not by pattern-matching the name.
 */
export function resolveInside(packsDir: string, name: string, op: string): string {
  if (!name || /[\x00-\x1f\x7f]/.test(name)) {
    throw new Error(
      `[plur] refusing to ${op} pack ${JSON.stringify(name)}: pack names must not be empty or contain NUL or control characters.`,
    )
  }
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

/** Directories in `packsDir` holding a pack whose manifest name is `manifestName`, sorted. */
export function installedDirsNamed(packsDir: string, manifestName: string | undefined): string[] {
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

export function pickInstallDirName(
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
export function staleCollisionCopies(packsDir: string, target: string, manifestName: string | undefined): string[] {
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
