/**
 * Joining a sync remote that already has history (`plur sync --join`): this
 * machine takes over the remote's history and adds its own memories to it, as
 * one commit on top. It is an ordinary sync with nothing in common yet. The
 * history is fetched first, into a temporary folder, because that can take
 * minutes; until `origin` is added the store is simply not connected.
 */
import { execFileSync, spawn } from 'child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { BACKUP_DIR } from './backup.js'
import { plurCommand } from './shell.js'
import { GIT_COMMAND_TIMEOUT_MS } from './store/async-lock.js'
import { gitEnv } from './sync-git.js'
import { PlurError } from './errors.js'

export class SyncJoinNeededError extends PlurError {
  constructor(root: string, remote: string) {
    // A credential in the address is not repeated.
    const address = /:\/\/[^/]*@/.test(remote) ? { placeholder: '<remote>' } : remote
    const command = plurCommand(['sync', '--join', address], { store: root }) ?? 'plur sync --join <remote>'
    super(
      'sync_join_needed',
      '[plur] that remote already holds a history this store is not part of, so nothing was pushed and nothing was changed.\n' +
      `If it is your own store, kept by another machine, join it: ${command}\n` +
      'Your memories here are kept and added to it.',
    )
    this.name = 'SyncJoinNeededError'
  }
}

/** The branch a remote keeps its store on, or null for an empty remote. Throws when the remote does not answer. */
export function remoteBranch(root: string, remote: string): string | null {
  const out = execFileSync('git', ['ls-remote', '--symref', '--', remote, 'HEAD', 'refs/heads/*'], {
    cwd: root, env: gitEnv(root), encoding: 'utf8', timeout: GIT_COMMAND_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const head = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(out)?.[1]
  const heads = [...out.matchAll(/^[0-9a-f]+\trefs\/heads\/(\S+)$/gm)].map(m => m[1])
  if (heads.length === 0) return null
  const branch = [head, 'main', 'master'].find(b => b !== undefined && heads.includes(b)) ?? (heads.length === 1 ? heads[0] : undefined)
  if (branch === undefined) throw new Error(`[plur] cannot tell which branch of the remote holds the store (${heads.slice(0, 5).join(', ')}). Set the remote's default branch.`)
  return branch
}

export interface FetchedHistory { dir: string; branch: string }

/** Fetch the remote's history into a temporary folder, outside any lock. Null for an empty remote. The caller removes `dir`. */
export async function fetchHistory(root: string, remote: string, progress: boolean): Promise<FetchedHistory | null> {
  const branch = remoteBranch(root, remote)
  if (branch === null) return null
  const dir = mkdtempSync(join(tmpdir(), 'plur-join-'))
  try {
    await new Promise<void>((done, fail) => {
      const child = spawn('git', ['clone', '--bare', '--single-branch', '--branch', branch, progress ? '--progress' : '--quiet', '--', remote, dir], {
        cwd: root, env: gitEnv(root), stdio: ['ignore', 'ignore', progress ? 'inherit' : 'pipe'], windowsHide: true,
      })
      let err = ''
      child.stderr?.on('data', c => { err = (err + String(c)).slice(-2000) })
      child.once('error', fail)
      child.once('close', code => code === 0 ? done() : fail(new Error(`[plur] the remote's history could not be fetched; nothing was changed. ${err.trim()}`)))
    })
    return { dir, branch }
  } catch (err) {
    rmSync(dir, { recursive: true, force: true })
    throw err
  }
}

/** Before a join changes them: a copy of the store's files, in backups/. */
export function keepBeforeJoin(root: string, files: readonly string[]): void {
  const kept = join(root, BACKUP_DIR, `before-join-${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}`)
  for (const file of files) {
    if (!existsSync(join(root, file))) continue
    mkdirSync(dirname(join(kept, file)), { recursive: true, mode: 0o700 })
    copyFileSync(join(root, file), join(kept, file))
  }
}
