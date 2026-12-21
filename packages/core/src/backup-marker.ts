/**
 * Machine-local record of how many engram entries PLUR last wrote to a store
 * file (`backups/.last-written.json`). Kept in a leaf module so `engrams.ts`
 * can record writes without importing `backup.ts` (which validates engrams).
 */
import * as fs from 'fs'
import * as path from 'path'
import { newFileMode } from './store-access.js'

/** Directory under the plur root holding snapshots and their state. */
export const BACKUP_DIR = 'backups'

/**
 * Where the count PLUR last wrote to a store file is recorded:
 * `backups/.last-written.json` in the STORE FILE's directory — for the default
 * layout that is the plur root, whose `backups/` is machine-local and
 * git-ignored. Derived from the store path alone, so the
 * writer ({@link recordLastWritten}, called by `saveEngrams`) and the reader
 * (`maybeDailyBackup`) agree without being told the root.
 */
export function lastWrittenPath(storePath: string): string {
  return path.join(path.dirname(storePath), BACKUP_DIR, '.last-written.json')
}

/**
 * Record how many engram records PLUR just wrote to `storePath`.
 *
 * Called by `saveEngrams` after its write lands (and by `restoreBackup`).
 * Written only where a backup directory already exists next to the store — the
 * first snapshot creates it — so a pack's or a migration's scratch store file
 * never grows a `backups/` directory. Best-effort and never throws: a missing
 * record only means the gate falls back to the last good snapshot's count.
 */
export function recordLastWritten(storePath: string, count: number): void {
  try {
    const dir = path.join(path.dirname(storePath), BACKUP_DIR)
    if (!fs.existsSync(dir)) return
    const record = { file: path.basename(storePath), count }
    fs.writeFileSync(lastWrittenPath(storePath), JSON.stringify(record) + '\n', { encoding: 'utf8', mode: newFileMode(storePath) })
  } catch {
    /* the store write itself succeeded; the gate falls back to the snapshot baseline */
  }
}

/** The count PLUR last wrote to `storePath`, or undefined when none is recorded. */
export function readLastWritten(storePath: string): number | undefined {
  try {
    const rec = JSON.parse(fs.readFileSync(lastWrittenPath(storePath), 'utf8'))
    if (rec?.file !== path.basename(storePath)) return undefined
    return typeof rec.count === 'number' && Number.isInteger(rec.count) && rec.count >= 0 ? rec.count : undefined
  } catch {
    return undefined
  }
}
