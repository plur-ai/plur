/**
 * The one rule for a folder whose files PLUR believes or deletes: session
 * markers, hook state, the folder question's one-time codes. Another local
 * user can create such a folder first (the temp folder is shared on Linux), or
 * plant a symlink where it belongs, to place, read or delete files.
 *
 * Imports Node built-ins only, so a hook can use it without loading the engine.
 */
import { chmodSync, lstatSync, mkdirSync, type Stats } from 'fs'

/** The folder's lstat when it is a real directory (not a symlink) owned by this user, else null. */
function ownDir(dir: string): Stats | null {
  try {
    const st = lstatSync(dir)
    if (st.isSymbolicLink() || !st.isDirectory()) return null
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && st.uid !== process.getuid()) return null
    return st
  } catch {
    return null
  }
}

/**
 * May files be deleted in `dir`: a real directory, ours. Its mode does not
 * matter for that. Creates and changes nothing.
 */
export function isOwnDir(dir: string): boolean {
  return ownDir(dir) !== null
}

/**
 * May the contents of `dir` be believed: {@link isOwnDir}, and no other user
 * can write there. What others could plant is never read. Creates and changes nothing. Windows has no mode bits, so
 * only the first half is checked there.
 */
export function isPrivateDir(dir: string): boolean {
  const st = ownDir(dir)
  return st !== null && (process.platform === 'win32' || (st.mode & 0o022) === 0)
}

/**
 * Create `dir` with mode 0700, or check the one that is there: false when it
 * is not {@link isOwnDir}. Our own folder that others can only read is set to
 * 0700. One that others can write to is refused, because what is in it may be
 * theirs; with `tightenWritable` it is set to 0700 too, for a folder an older
 * PLUR created with the default mode and whose contents do not grant anything.
 */
export function ensurePrivateDir(dir: string, opts: { tightenWritable?: boolean } = {}): boolean {
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }) } catch { return false }
  const st = ownDir(dir)
  if (!st) return false
  if (process.platform === 'win32' || (st.mode & 0o077) === 0) return true
  if ((st.mode & 0o022) !== 0 && !opts.tightenWritable) return false
  try { chmodSync(dir, 0o700) } catch { return false }
  return true
}
