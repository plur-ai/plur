/**
 * Unified upward directory walker shared across folder policy, project config,
 * store discovery, git probing, store permissions, and extension approvals.
 */
import { existsSync, realpathSync } from 'fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'

export interface WalkUpOptions {
  /**
   * Canonicalize the starting path (and ceiling, if given) via `realpathSync.native`
   * before walking. When `false`, only `path.resolve()` is applied (default: `false`).
   */
  canonicalize?: boolean
  /**
   * Stop ceiling directory (typically `$HOME`). By default, the walk stops
   * BEFORE visiting `ceiling` or any ancestor of `ceiling`. Set
   * `includeCeiling: true` to visit `ceiling` itself and stop before any
   * ancestor above it.
   */
  ceiling?: string
  /** When `true` and `ceiling` is set, visit `ceiling` itself before stopping (default: `false`). */
  includeCeiling?: boolean
  /**
   * When `true` (default), stop before visiting any strict ancestor above
   * `ceiling` (e.g. `/Users` or `/` when `ceiling` is `$HOME`). Set `false`
   * to stop only on exact equality with `ceiling`.
   */
  stopAboveCeiling?: boolean
  /**
   * Stop AFTER visiting a directory that contains `.git` (the repo root itself
   * is visited, nothing above it). Default: `false`.
   */
  stopAtGitRoot?: boolean
  /** Maximum number of directories to visit (including the start dir). Undefined = unbounded. */
  maxDepth?: number
}

export interface WalkUpStepInfo {
  readonly depth: number
  readonly atCeiling: boolean
  readonly isStart: boolean
}

/** Resolve symlinks and on-disk letter case (`realpathSync.native`), walking up for non-existent tails. */
export function canonicalizePath(p: string, real: (x: string) => string = realpathSync.native): string {
  const abs = resolve(p)
  try { return real(abs) } catch {}
  // Non-existent path cannot be realpath'd directly: resolve the deepest existing ancestor and re-append the tail.
  const tail: string[] = []
  let cur = abs
  for (;;) {
    const parent = dirname(cur)
    if (parent === cur) return abs
    tail.unshift(basename(cur))
    cur = parent
    try { return join(real(cur), ...tail) } catch {}
  }
}

/** True when `child` is equal to or inside `parent`. */
export function isPathWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

/**
 * Walk upward from `startDir` toward filesystem root, calling `visit(dir, info)`
 * at each directory. Returning a value other than `undefined` stops the walk
 * immediately and returns it; returning `undefined` continues to `dirname(dir)`.
 *
 * Guarantees termination via visited-set cycle guard, filesystem root stop
 * (`dirname(dir) === dir`), ceiling stop, optional `.git` stop, and optional `maxDepth`.
 */
export function walkUpToCeiling<T>(
  startDir: string,
  visit: (dir: string, info: WalkUpStepInfo) => T | undefined,
  opts: WalkUpOptions = {},
): T | undefined {
  const useCanon = opts.canonicalize === true
  const start = useCanon ? canonicalizePath(startDir) : resolve(startDir)
  const ceilingCanon = opts.ceiling !== undefined ? canonicalizePath(opts.ceiling) : undefined
  const includeCeiling = opts.includeCeiling === true
  const stopAboveCeiling = opts.stopAboveCeiling !== false
  const maxDepth = opts.maxDepth

  const visited = new Set<string>()
  let dir = start
  for (let depth = 0; maxDepth === undefined || depth < maxDepth; depth++) {
    if (visited.has(dir)) break
    visited.add(dir)

    let atCeiling = false
    if (ceilingCanon !== undefined) {
      const dirCanon = useCanon ? dir : canonicalizePath(dir)
      atCeiling = dirCanon === ceilingCanon
      if (!atCeiling && stopAboveCeiling && isPathWithin(dirCanon, ceilingCanon)) break
      if (atCeiling && !includeCeiling) break
    }

    const result = visit(dir, { depth, atCeiling, isStart: depth === 0 })
    if (result !== undefined) return result

    if (atCeiling) break
    if (opts.stopAtGitRoot && existsSync(join(dir, '.git'))) break

    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}
