/**
 * The owner's approvals, `<PLUR home>/extensions-approved.yaml`. An approval
 * names one extension, its version, and the hash of every file of it.
 *
 * It is a plain file: a program running as the owner can write it. What is
 * checked here keeps out files that came from somewhere else.
 */
import { spawnSync } from 'child_process'
import { existsSync, lstatSync, realpathSync } from 'fs'
import { dirname, join } from 'path'
import yaml from 'js-yaml'
import { atomicWrite } from '../atomic-write.js'
import { withLock } from '../file-lock.js'
import { extensionNameProblem } from './names.js'
import { PERMISSIONS, readPlainFile, type ExtensionPermission } from './package-tree.js'
import type { Polices } from './policy-fallback.js'

export interface ExtensionApproval {
  name: string
  package: string
  version: string
  source: string
  /** The hash of every file of the installed extension, dependencies included. */
  hash: string
  permissions: ExtensionPermission[]
  hooks: string[]
  polices: Polices
  /** The PLUR home it was given for. */
  home: string
  approved_at: string
}

export type ApprovalsRead =
  | { status: 'ok'; approvals: ExtensionApproval[] }
  | { status: 'unusable'; problem: string }

export function approvalsPath(root: string): string {
  return join(root, 'extensions-approved.yaml')
}

/**
 * Does a git repository track this file? Then it came with the repository, or
 * would leave with it. `null`: there is a repository and git gave no answer.
 */
function trackedByGit(file: string): boolean | null {
  let dir = dirname(realpathSync(file))
  while (!existsSync(join(dir, '.git'))) {
    const up = dirname(dir)
    if (up === dir) return false
    dir = up
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')))
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', 'ls-files', '--error-unmatch', '--', 'extensions-approved.yaml'],
    { cwd: dirname(realpathSync(file)), env, stdio: 'ignore', timeout: 5000, windowsHide: true })
  return r.status === 0 ? true : r.status === 1 ? false : null
}

function isApproval(v: unknown): v is ExtensionApproval {
  const a = v as Record<string, unknown> | null
  return a !== null && typeof a === 'object' && extensionNameProblem(a.name) === null
    && ['package', 'version', 'source', 'home', 'approved_at'].every(k => typeof a[k] === 'string')
    && typeof a.hash === 'string' && /^sha256:[0-9a-f]{64}$/.test(a.hash)
    && Array.isArray(a.hooks) && a.hooks.every(h => typeof h === 'string')
    && Array.isArray(a.permissions) && a.permissions.every(p => Object.hasOwn(PERMISSIONS, p as string))
    && typeof (a.polices as Polices | undefined)?.write === 'boolean' && typeof (a.polices as Polices).serve === 'boolean'
}

/**
 * Read the approvals. None of them count when the file is a link, belongs to
 * another account, can be written by others, is tracked by a git repository,
 * or is not a list of approvals as PLUR writes it.
 */
export function readApprovals(root: string): ApprovalsRead {
  const path = approvalsPath(root)
  const unusable = (problem: string): ApprovalsRead => ({ status: 'unusable', problem: `${path} ${problem}` })
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return { status: 'ok', approvals: [] }
  if (!stat.isFile()) return unusable('is not a plain file')
  if (process.getuid) {
    if (stat.uid !== process.getuid()) return unusable('belongs to another account')
    if ((stat.mode & 0o022) !== 0) return unusable('can be written by other accounts')
  }
  let doc: unknown
  try { doc = yaml.load(readPlainFile(path).toString('utf8'), { schema: yaml.JSON_SCHEMA }) } catch { return unusable('cannot be read') }
  const list = (doc as { approved?: unknown } | null)?.approved
  if (!Array.isArray(list) || !list.every(isApproval) || new Set(list.map(a => a.name)).size !== list.length) {
    return unusable('is not a list of approvals')
  }
  if (list.length > 0) {
    const tracked = trackedByGit(path)
    if (tracked !== false) return unusable(tracked ? 'is tracked by a git repository' : 'is in a git repository, and git did not say whether it tracks the file')
  }
  return { status: 'ok', approvals: list }
}

function changeApprovals(root: string, change: (approvals: ExtensionApproval[]) => ExtensionApproval[]): void {
  const path = approvalsPath(root)
  withLock(path, () => {
    const read = readApprovals(root)
    if (read.status === 'unusable') throw new Error(`[plur] ${read.problem}. Remove or repair it, then approve your extensions again.`)
    const next = change(read.approvals)
    if (next.length === 0 && read.approvals.length === 0) return
    atomicWrite(path, yaml.dump({ version: 1, approved: next }, { lineWidth: 120, noRefs: true }), { mode: 0o600 })
  })
}

/** Record an approval, in place of an earlier one for the same extension. Callers ask the owner first. */
export function recordApproval(root: string, approval: ExtensionApproval): void {
  changeApprovals(root, list => [...list.filter(a => a.name !== approval.name), approval])
}

export function dropApproval(root: string, name: string): void {
  changeApprovals(root, list => list.filter(a => a.name !== name))
}
