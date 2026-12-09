import * as fs from 'fs'
import * as path from 'path'
import { atomicWrite, fsyncDir } from './atomic-write.js'
import { logger } from './logger.js'
import { freshDuplicateId, renameEngramIdRefs, sameEngramContent, type IdRename } from './engram-ids.js'
import { PlurError } from './errors.js'

/**
 * Held records of an in-flight (or interrupted) git sync (`plur-held.json`
 * recovery, split from engrams.ts).
 */

/**
 * A store file whose working-tree copy held records the sync push set withholds
 * (scope:local engrams; on a `shared` remote also personal/private engrams and
 * derived sibling records), set aside while `git pull` runs.
 */
export interface HeldFile {
  file: string
  /** Working-tree bytes before the hold — restored verbatim when the pull left the file alone. */
  saved: string
  /** The index blob the working tree was reset to (== HEAD after the sync's commit), trimmed. */
  staged: string
  /** Records present in the working tree but never committed. */
  held: unknown[]
  /** Extension slots of records that are committed without them (a `shared` remote), by engram id. */
  slots?: Record<string, Record<string, unknown>>
}

/** Recovery file for held records, inside `.git` so no `git add` can ever stage it. */
export const HELD_RECOVERY_FILE = 'plur-held.json'

/** History reason for a held (never-pushed) record re-id'd against a pulled one. */
export const SYNC_HELD_RENAME_REASON =
  'sync: a pulled engram arrived with the id of a local engram that was never pushed; the local one was given a fresh id'

/** Where a sync rooted at `root` keeps its held records while the tree is reset. */
export function heldRecoveryPath(root: string): string {
  return path.join(root, '.git', HELD_RECOVERY_FILE)
}

/** Thrown when a held-records recovery file exists but cannot be read. */
export class HeldRecoveryUnreadableError extends PlurError {
  constructor(readonly filePath: string, readonly cause: unknown) {
    super(
      'held_recovery_unreadable',
      `[plur] cannot read ${filePath}: ${cause}\n` +
      `This file holds scope:local (never-pushed) records that an interrupted 'plur sync' set aside. ` +
      `PLUR will not sync or delete it while it is unreadable. Inspect it (it is JSON), repair it, and retry.`,
    )
    this.name = 'HeldRecoveryUnreadableError'
  }
}

/**
 * The held records of a sync that has not finished restoring them, or null when
 * there are none. They are persisted on disk between resetting the working
 * tree and restoring it, so a Ctrl-C, SIGTERM or SIGKILL during the pull
 * cannot delete scope:local engrams.
 */
export function readHeldRecovery(root: string): HeldFile[] | null {
  const p = heldRecoveryPath(root)
  if (!fs.existsSync(p)) return null
  let v: unknown
  try {
    v = JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch (err) {
    throw new HeldRecoveryUnreadableError(p, err)
  }
  const files = (v as { files?: unknown } | null)?.files
  if (!Array.isArray(files) || !files.every(f =>
    f && typeof f.file === 'string' && typeof f.saved === 'string' && typeof f.staged === 'string' && Array.isArray(f.held))) {
    throw new HeldRecoveryUnreadableError(p, new Error('not a held-records file'))
  }
  return files as HeldFile[]
}

/** The recovery file's raw `merge_renames`, or null (absent / unreadable). */
function rawHeldMergeRenames(root: string): IdRename[] | null {
  try {
    const v = JSON.parse(fs.readFileSync(heldRecoveryPath(root), 'utf8')) as { merge_renames?: unknown } | null
    const r = v?.merge_renames
    if (!Array.isArray(r) || !r.every(x => x && typeof x.from === 'string' && typeof x.to === 'string')) return null
    return r.map(x => ({ from: x.from as string, to: x.to as string }))
  } catch {
    return null
  }
}

/**
 * Engram renames a sync's record merge made to committed engrams while records were held aside; references in the
 * held records are rewritten with them. Saved with the held records BEFORE the merge commit so a crash after the
 * commit keeps it. Applies only once the merge is concluded: while `.git/MERGE_HEAD` exists this returns [].
 */
export function readHeldMergeRenames(root: string): IdRename[] {
  if (fs.existsSync(path.join(root, '.git', 'MERGE_HEAD'))) return []
  return rawHeldMergeRenames(root) ?? []
}

/**
 * Durably record `files` as held (write + fsync + rename + fsync dir), or delete
 * the recovery file when `files` is empty. Called BEFORE the tree is reset and
 * again, to delete it, only AFTER every held record is back.
 */
export function writeHeldRecovery(root: string, files: readonly HeldFile[], mergeRenames?: readonly IdRename[] | null): void {
  const p = heldRecoveryPath(root)
  if (files.length === 0) {
    try { fs.unlinkSync(p) } catch { return }
    fsyncDir(path.dirname(p))
    return
  }
  // `undefined` keeps the merge renames already saved (a rewrite of the held
  // records, e.g. after some were restored); `null` drops them (a new hold).
  const merge = mergeRenames === undefined ? rawHeldMergeRenames(root) : mergeRenames
  atomicWrite(p, JSON.stringify({
    version: 1,
    note: 'Records a plur sync set aside during git pull (never pushed). Restored automatically; do not delete by hand.',
    files,
    ...(merge && merge.length > 0 ? { merge_renames: merge } : {}),
  }), { mode: 0o600 })
}

/**
 * Held records to put back into a record list, and the renames that needs.
 *
 * A held record whose id the list already carries with
 * DIFFERENT content is a different engram (two machines minting the same id on
 * the same day) — the held one, never pushed, gets {@link freshDuplicateId}. A
 * held record identical to one already there is not appended twice (the
 * restore already happened, or a writer persisted it). Deterministic, so a
 * reader's view and the eventual restore agree on every id.
 */
export function mergeHeldRecords(current: readonly unknown[], held: readonly unknown[]): { held: unknown[]; renames: IdRename[] } {
  const idOf = (r: unknown) => (r as { id?: unknown } | null)?.id
  const byId = new Map<string, unknown[]>()
  const taken = new Set<string>()
  for (const r of [...current, ...held]) { const id = idOf(r); if (typeof id === 'string') taken.add(id) }
  for (const r of current) {
    const id = idOf(r)
    if (typeof id === 'string') byId.set(id, [...(byId.get(id) ?? []), r])
  }
  const out: unknown[] = []
  const renames: IdRename[] = []
  for (const r of held) {
    const id = idOf(r)
    const same = typeof id === 'string' ? byId.get(id) : undefined
    if (!same) { out.push(r); continue }
    if (same.some(p => sameEngramContent(p, r))) continue
    // Already restored under its fresh id (an earlier, interrupted restore).
    const first = freshDuplicateId(id as string, r, new Set())
    if ((byId.get(first) ?? []).some(p => sameEngramContent(p, { ...(r as object), id: first }))) continue
    const to = freshDuplicateId(id as string, r, taken)
    taken.add(to)
    renames.push({ from: id as string, to })
    out.push({ ...(r as object), id: to })
  }
  return { held: out, renames }
}

/** Held engrams.yaml records for the store at `filePath`, or null (not a synced root / nothing held / unreadable). */
export function heldEngramsFor(filePath: string): { held: unknown[]; slots: NonNullable<HeldFile['slots']>; renames: ReadonlyMap<string, string> } | null {
  if (path.basename(filePath) !== 'engrams.yaml') return null
  const root = path.dirname(path.resolve(filePath))
  if (!fs.existsSync(heldRecoveryPath(root))) return null
  try {
    const file = readHeldRecovery(root)?.find(f => f.file === 'engrams.yaml')
    if (!file) return null
    // A concluded merge renamed committed engrams: held references follow.
    const renames = new Map(readHeldMergeRenames(root).map(r => [r.from, r.to] as const))
    return { held: renames.size > 0 ? file.held.map(r => renameEngramIdRefs(r, renames)) : file.held, slots: file.slots ?? {}, renames }
  } catch (err) {
    logger.warning(`${(err as Error).message}`)
    return null
  }
}
