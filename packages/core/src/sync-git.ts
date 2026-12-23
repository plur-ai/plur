/**
 * Git, for `plur sync`: each command works on the repository in the store
 * folder. Left to itself git looks for one: in its `GIT_*` variables, which it
 * sets for a hook of some other project, and in the folders above.
 */
import { execFileSync } from 'child_process'
import { existsSync, lstatSync, readdirSync, realpathSync } from 'fs'
import { dirname, join, resolve } from 'path'
import { assertLocksHeld, GIT_COMMAND_TIMEOUT_MS, LockLostError } from './store/async-lock.js'

/** Sibling sidecar YAML files stripped alongside `engrams.yaml` during sync. */
export const SIBLING_STRIP_FILES = ['episodes.yaml', 'candidates.yaml', 'tensions.yaml'] as const

/**
 * The variables that tell git where a repository is, or change its settings
 * for one command (`git rev-parse --local-env-vars`). Those a login can need
 * stay, GIT_SSH_COMMAND and GIT_CONFIG_COUNT among them.
 */
const LOCATION = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_GRAFT_FILE', 'GIT_SHALLOW_FILE', 'GIT_REPLACE_REF_BASE', 'GIT_NO_REPLACE_OBJECTS',
  'GIT_QUARANTINE_PATH', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM'])

/** The environment for a git command that runs in `root`, where git may look for a repository and not above it. */
export function gitEnv(root: string): NodeJS.ProcessEnv {
  const real = existsSync(root) ? realpathSync.native(root) : resolve(root)
  return { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !LOCATION.has(k.toUpperCase()))), GIT_CEILING_DIRECTORIES: dirname(real) }
}

/** The same, with the store's own repository named. */
export const storeGitEnv = (root: string): NodeJS.ProcessEnv => ({ ...gitEnv(root), GIT_DIR: resolve(root, '.git'), GIT_WORK_TREE: resolve(root) })

interface GitOptions { input?: string; index?: string }

/** A git command's output as it is. Its messages are not shown: an error carries them. */
export function gitRaw(args: string[], root: string, { input, index }: GitOptions = {}): string {
  // A git command blocks the event loop for up to its timeout, so a lock held
  // around sync cannot heartbeat from a timer. Touch it here, before each one.
  assertLocksHeld()
  // Node's default output limit is 1 MB, and store files are larger.
  return execFileSync('git', args, {
    cwd: root, encoding: 'utf8', timeout: GIT_COMMAND_TIMEOUT_MS, maxBuffer: 1 << 30, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    env: { ...storeGitEnv(root), ...(index ? { GIT_INDEX_FILE: index } : {}) }, ...(input === undefined ? {} : { input }),
  })
}
export const git = (args: string[], root: string, options?: GitOptions): string => gitRaw(args, root, options).trim()

/** Null when the command fails; a lost lock is not such a failure. */
export function gitSafe(args: string[], root: string): string | null {
  try {
    return git(args, root)
  } catch (err) {
    if (err instanceof LockLostError) throw err
    return null
  }
}

/** Does the store have a repository? What a `git init` that was stopped left is none: it holds nothing yet, and the next one finishes it. */
export function isGitRepo(root: string): boolean {
  const dir = join(root, '.git')
  if (!existsSync(dir)) return false
  if (!lstatSync(dir).isDirectory() || ['HEAD', 'objects', 'refs'].every(n => existsSync(join(dir, n)))) return true
  const holds = (d: string): boolean => existsSync(d) && readdirSync(d, { withFileTypes: true }).some(e => !e.isDirectory() || holds(join(d, e.name)))
  return ['packed-refs', 'logs', 'index', 'commondir'].some(n => existsSync(join(dir, n))) || holds(join(dir, 'objects')) || holds(join(dir, 'refs'))
}

/** Why the store's `.git` is not a repository of its own, or null when it is. */
export function repositoryProblem(root: string): string | null {
  const dir = join(root, '.git')
  if (!lstatSync(dir).isDirectory()) return 'it is a link to a repository somewhere else'
  let out: string[]
  try {
    // Found by git itself, which also checks who owns it.
    out = execFileSync('git', ['rev-parse', '--absolute-git-dir', '--git-common-dir', '--show-toplevel'], { cwd: root, env: gitEnv(root), encoding: 'utf8', timeout: GIT_COMMAND_TIMEOUT_MS, stdio: 'pipe' }).trim().split(/\r?\n/)
  } catch (err) {
    return `git says: ${String((err as { stderr?: unknown }).stderr || (err as Error).message).trim()}`
  }
  const real = (path: string): string => { try { return realpathSync.native(resolve(root, path)) } catch { return path } }
  if (real(out[0]) !== real('.git') || real(out[1]) !== real('.git')) return `it is a part of the repository ${out[1]}`
  return real(out[2]) === real('.') ? null : `its files are in ${out[2]}`
}

/** Refuse a store whose `.git` is not a repository of its own: its memories would go wherever that one is pushed. */
export function assertOwnRepository(root: string): void {
  const problem = isGitRepo(root) ? repositoryProblem(root) : null
  if (problem === null) return
  throw new Error(`[plur] refusing to sync: ${join(root, '.git')} is not a complete git repository of this store: ${problem}\n`
    + 'Nothing was changed. Repair it, or move it out of the store and connect again: plur sync --join <remote>')
}
