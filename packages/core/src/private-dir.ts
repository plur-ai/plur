/**
 * The one rule for a folder whose files PLUR believes or deletes: session
 * markers, hook state, the folder question's one-time codes. Another local
 * user can create such a folder first (the temp folder is shared on Linux), or
 * plant a symlink where it belongs, to place, read or delete files.
 *
 * Imports Node built-ins only, so a hook can use it without loading the engine.
 */
import { createHash } from 'crypto'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, type Stats } from 'fs'
import { join, resolve } from 'path'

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

/**
 * Does the file system under `dir` keep file modes? A Windows drive mounted in
 * WSL (and exFAT, some network mounts) reports 0777 for every folder whatever
 * chmod does. Tried on a new folder, so a folder somebody else left writable
 * is not mistaken for such a drive. When it cannot be tried: yes.
 */
function keepsModes(dir: string): boolean {
  let probe: string
  try { probe = mkdtempSync(join(dir, '.plur-mode-')) } catch { return true }
  try { return (lstatSync(probe).mode & 0o022) === 0 } catch { return true } finally {
    try { rmdirSync(probe) } catch { /* an empty folder stays behind */ }
  }
}

/**
 * Where the one-time codes of the store at `root` go when its own drive keeps
 * no file modes: a folder in /tmp named for this user and store, or null
 * (Windows). Not `os.tmpdir()`: the hook that issues a code and the shell that
 * redeems it may have different TMPDIRs.
 */
export function folderCodeFallbackDir(root: string): string | null {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return null
  let real = resolve(root)
  try { real = realpathSync.native(real) } catch { /* not there yet */ }
  return `/tmp/plur-codes-${process.getuid()}-${createHash('sha256').update(real).digest('hex').slice(0, 16)}`
}

/**
 * The folder for the folder question's one-time codes: `<root>/folder-nonces`.
 * Only when that one is not private because its drive keeps no modes, the
 * {@link folderCodeFallbackDir}. Whoever uses either still checks it
 * ({@link isPrivateDir}, {@link ensurePrivateDir}).
 */
export function folderCodeDir(root: string): string {
  const own = join(root, 'folder-nonces')
  const fallback = folderCodeFallbackDir(root)
  return fallback !== null && isOwnDir(own) && !isPrivateDir(own) && !keepsModes(root) ? fallback : own
}
