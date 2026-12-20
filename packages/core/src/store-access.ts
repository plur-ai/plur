/**
 * Who may read PLUR's own store (`~/.plur`, `PLUR_PATH`, `--path`) on disk.
 * What PLUR creates there is 0600 in 0700 folders. A store an older version
 * made with the platform's default keeps its files as they are; its folder
 * becomes 0700 at the first write, which closes everything inside.
 *
 * Left as they are: a folder shared on purpose ({@link sharedOnPurpose}), a
 * store inside a repository, another user's folder, every store outside the
 * root, and Windows. Imports Node built-ins only.
 */
import { chmodSync, existsSync, mkdirSync, realpathSync, statSync } from 'fs'
import { homedir } from 'os'
import { dirname, join, resolve, sep } from 'path'
import { plurRoot } from './plur-home.js'
import { walkUpToCeiling } from './fs-walk.js'

/** Each root PLUR was opened on, and whether it is the owner's only: decided at the first write after each opening. */
const roots = new Map<string, boolean | undefined>()

/** `root` is PLUR's own store. Changes nothing on disk. */
export function registerStoreRoot(root: string): void {
  roots.set(resolve(root), undefined)
}

/**
 * Did someone open this folder to others? Writable by everyone (not the
 * sticky temp folder), setgid, or writable by a group. A group with the
 * user's own number is the user's alone (the Linux default, where a plain
 * mkdir gives 0775), so that one does not count.
 */
export function sharedOnPurpose(st: { mode: number; uid: number; gid: number }): boolean {
  if ((st.mode & 0o1000) !== 0) return false
  return (st.mode & 0o2002) !== 0 || ((st.mode & 0o020) !== 0 && st.gid !== st.uid)
}

/** Is `dir` inside a repository? One at `dir` itself (`plur sync`) or at the home folder (dotfiles) is not meant. */
function insideRepository(dir: string): boolean {
  const parent = dirname(dir)
  if (parent === dir) return false
  return walkUpToCeiling(
    parent,
    at => dirname(at) === at ? false : (existsSync(join(at, '.git')) ? true : undefined),
    { ceiling: homedir(), stopAboveCeiling: false },
  ) ?? false
}

function closeRoot(root: string): boolean {
  if (process.platform === 'win32') return false
  try {
    // The folder itself, or the one it is about to be created in.
    let at = root
    while (!existsSync(at)) at = dirname(at)
    const real = realpathSync(at)
    const st = statSync(real)
    if (sharedOnPurpose(st) || insideRepository(at === root ? real : join(real, 'new'))) return false
    if (at !== root) return true
    if (st.uid !== process.getuid?.()) return false
    if ((st.mode & 0o077) !== 0) chmodSync(real, st.mode & 0o700)
    return true
  } catch {
    return false
  }
}

/** Is `path`, about to be written, in a store that is the owner's only? The first call for a root closes it. */
function inPrivateStore(path: string): boolean {
  const at = resolve(path)
  const home = resolve(plurRoot())
  if (!roots.has(home)) roots.set(home, undefined)
  for (const [root, known] of roots) {
    if (at !== root && !at.startsWith(root + sep)) continue
    let priv = known
    if (priv === undefined) {
      priv = closeRoot(root)
      // Not yet there: looked at again once it is.
      if (existsSync(root)) roots.set(root, priv)
    }
    return priv
  }
  return false
}

/** The mode for a new file at `path`; undefined: the platform's default. */
export function newFileMode(path: string): number | undefined {
  return inPrivateStore(path) ? 0o600 : undefined
}

/** Create the folder `dir` and what is missing above it. */
export function makeStoreDir(dir: string): void {
  mkdirSync(dir, { recursive: true, ...(inPrivateStore(dir) ? { mode: 0o700 } : {}) })
}

/** security audit 2026-11-06: files derived from a store take the store file's mode (undefined when it cannot be stat'ed); in PLUR's own store, 0600. */
export function storeFileMode(storeFile: string): number | undefined {
  const own = newFileMode(storeFile)
  if (own !== undefined) return own
  try { return statSync(storeFile).mode & 0o777 } catch { return undefined }
}
