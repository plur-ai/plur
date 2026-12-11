import { readFileSync, writeFileSync, unlinkSync } from 'fs'
import { join } from 'path'
import { hostname, setPriority } from 'os'
import { spawn } from 'child_process'
import { createPlur, type GlobalFlags } from '../plur.js'

/**
 * Background embedding-cache build (`hook-inject --warm-embeddings`), started
 * after a hybrid deadline fallback on a cold cache: detached, lowest CPU
 * priority, single-flight per store (`.embeddings-warming` marker), bounded by
 * PLUR_WARM_CEILING_MS. Takes no store write lock; cache is written atomically.
 */
export const WARM_MARKER = '.embeddings-warming'

export const WARM_CEILING_MS =
  parseInt(process.env.PLUR_WARM_CEILING_MS ?? '', 10) || 60 * 60_000

/**
 * Is the marker at `path` held by a live build? False when there is no marker,
 * when its holder is a dead pid on this host, or when it is at least
 * WARM_CEILING_MS old. A marker on another host cannot be probed, so only its
 * age counts.
 */
export function warmMarkerHeld(path: string, now = Date.now()): boolean {
  let raw: string
  try { raw = readFileSync(path, 'utf8') } catch { return false }
  const [host, pidRaw, tsRaw] = raw.trim().split(':')
  const age = now - Number(tsRaw)
  let alive = host !== hostname()
  if (host === hostname()) {
    try { process.kill(Number(pidRaw), 0); alive = true } catch (e: unknown) {
      alive = (e as NodeJS.ErrnoException)?.code === 'EPERM'
    }
  }
  return alive && Number.isFinite(age) && age < WARM_CEILING_MS
}

/** Take the single-flight marker, or false when a live build holds it. */
export function claimWarmMarker(path: string, now = Date.now()): boolean {
  const token = `${hostname()}:${process.pid}:${now}`
  try { writeFileSync(path, token, { flag: 'wx' }); return true } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return false
  }
  try {
    if (warmMarkerHeld(path, now)) return false
    unlinkSync(path)
    writeFileSync(path, token, { flag: 'wx' })
    return true
  } catch {
    return false
  }
}

export async function warmEmbeddingCache(flags: GlobalFlags): Promise<void> {
  const plur = createPlur(flags)
  const marker = join(plur.storageRoot, WARM_MARKER)
  if (!claimWarmMarker(marker)) return
  const release = () => {
    try { if (readFileSync(marker, 'utf8').includes(`:${process.pid}:`)) unlinkSync(marker) } catch { /* gone */ }
  }
  const ceiling = setTimeout(() => { release(); process.exit(0) }, WARM_CEILING_MS)
  ceiling.unref()
  for (const [sig, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]] as const) {
    process.once(sig, () => { release(); process.exit(code) })
  }
  // Lowest CPU priority by default so warming never competes with the editor.
  // PLUR_WARM_NICE (0–19) lets a user raise it.
  const nice = parseInt(process.env.PLUR_WARM_NICE ?? '', 10)
  try {
    setPriority(Number.isInteger(nice) && nice >= 0 && nice <= 19 ? nice : 19)
  } catch { /* not permitted — run at normal priority */ }
  try {
    await plur.similaritySearch('embedding cache warm-up', { limit: 1 })
  } catch { /* best-effort: the next fallback tries again */ } finally {
    release()
  }
}

export function startEmbeddingWarmup(storageRoot: string, flags: GlobalFlags): void {
  if (warmMarkerHeld(join(storageRoot, WARM_MARKER))) return
  const entry = process.argv[1]
  if (!entry) return
  const args = [entry, 'hook-inject', '--warm-embeddings', ...(flags.path ? ['--path', flags.path] : [])]
  try {
    spawn(process.execPath, args, { detached: true, stdio: 'ignore', cwd: process.cwd(), env: process.env }).unref()
  } catch { /* fail-open: the next fallback tries again */ }
}
