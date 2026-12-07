/**
 * Joining a sync remote that already has history (`plur sync --join`): this
 * machine takes over the remote's history and adds its own memories to it, as
 * one commit on top. Nothing is pushed over the remote, and no git merge runs
 * in the working files.
 *
 * Order, so that a process killed anywhere loses nothing: the history is
 * fetched into a temporary folder; the local files are copied to `backups/`;
 * the merged files are written, each in one step, and hold everything the
 * local ones held; only then does the repository change. Until `origin` is
 * added, the last step, the store is simply not connected, and the join can
 * be run again. After that, an ordinary sync finishes it.
 */
import { execFileSync, spawn } from 'child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import * as yaml from 'js-yaml'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { atomicWrite } from './atomic-write.js'
import { BACKUP_DIR, recordLastWritten } from './backup.js'
import { engramStoreEntries, recordIdRenames, sameEngramContent } from './engrams.js'
import { recordStoreSync, storeRecordMap } from './history.js'
import { asReceived } from './sync-shared.js'
import { plurCommand } from './shell.js'
import { GIT_COMMAND_TIMEOUT_MS } from './store/async-lock.js'
import { SIBLING_STRIP_FILES, _syncInternals as s } from './sync.js'

/** Files an older version committed and this one does not: left as the remote has them. */
const LEGACY_FILES = new Set(['.tensions-purged'])

export class SyncJoinNeededError extends Error {
  constructor(root: string, remote: string) {
    // A credential in the address is not repeated.
    const address = /:\/\/[^/]*@/.test(remote) ? { placeholder: '<remote>' } : remote
    const command = plurCommand(['sync', '--join', address], { store: root }) ?? 'plur sync --join <remote>'
    super(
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
    cwd: root, encoding: 'utf8', timeout: GIT_COMMAND_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'],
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
        cwd: root, stdio: ['ignore', 'ignore', progress ? 'inherit' : 'pipe'], windowsHide: true,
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

type Row = { statement?: unknown; created_at?: unknown } | null

/** One memory on both sides, although its counters moved apart (this machine started from a copy of the store). */
const sameMemory = (theirs: unknown, ours: unknown): boolean => {
  const [t, o] = [theirs as Row, ours as Row]
  return sameEngramContent(theirs, ours)
    || (typeof o?.statement === 'string' && o.statement === t?.statement && (o.created_at ?? t?.created_at) === (t?.created_at ?? o.created_at))
}

/**
 * Put the store of `root` on top of the fetched history. The caller holds the
 * store locks, and runs an ordinary sync afterwards, which commits and pushes.
 */
export function adoptHistory(root: string, remote: string, { dir, branch }: FetchedHistory, shared = false): void {
  if (existsSync(join(root, '.git'))) s.assertNoUnmergedStoreFiles(root)
  const list = (file: string, text: string | null): unknown[] => {
    if (text === null) return []
    if (file === 'engrams.yaml') return engramStoreEntries(join(root, file), text, Buffer.byteLength(text))
    const parsed = yaml.load(text) ?? []
    if (!Array.isArray(parsed)) throw new Error(`[plur] ${file} is not a list; nothing was changed.`)
    return parsed
  }
  const local = (file: string): string | null => existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : null

  // Everything is read, checked and merged in memory before the first write.
  const fetched = s.git(['rev-parse', `refs/heads/${branch}`], dir)
  const tree = s.git(['ls-tree', '-r', '-z', fetched], dir).split('\0').filter(Boolean).map(l => {
    const [meta, file] = l.split('\t')
    return { mode: meta.split(' ')[0], file }
  })
  // Absent only when the tree does not list it; a failed read throws.
  const there = new Set(tree.map(t => t.file))
  const show = (file: string): string | null => there.has(file)
    ? execFileSync('git', ['cat-file', 'blob', `${fetched}:${file}`], { cwd: dir, encoding: 'utf8', timeout: GIT_COMMAND_TIMEOUT_MS, maxBuffer: 1 << 30 })
    : null
  const foreign = tree.filter(t => !(s.syncable(t.file) || LEGACY_FILES.has(t.file)) || (t.mode !== '100644' && t.mode !== '100755'))
  if (foreign.length > 0) {
    throw new Error(`[plur] refusing to join: the remote contains files outside the engram store (${foreign.slice(0, 10).map(f => f.file).join(', ')}). Remove them from the remote, or check that it is your store. Nothing was changed.`)
  }
  const write = new Map<string, string>()
  const put = (file: string, text: string) => { if (text !== local(file)) write.set(file, text) }

  const sent = s.withUniqueIds(list('engrams.yaml', show('engrams.yaml'))).rows
  const ids = new Set(sent.map(r => (r as { id?: unknown } | null)?.id))
  const theirs = shared ? sent.map(r => asReceived(r, undefined, ids)).filter(r => r !== undefined) : sent
  const clash = s.renameLocalClashes([], s.withUniqueIds(list('engrams.yaml', local('engrams.yaml'))).rows, theirs, sameMemory)
  const renamed = new Map(clash.renames.map(r => [r.from, r.to] as const))
  const engrams = s.mergeRecordLists([], clash.ours, theirs)
  put('engrams.yaml', yaml.dump({ ...(yaml.load(local('engrams.yaml') ?? '') as object | null), engrams }, s.YAML_DUMP_OPTS))
  for (const file of SIBLING_STRIP_FILES) {
    const t = list(file, show(file)).filter(shared && file === 'tensions.yaml' ? s.siblingKeep(new Set(theirs.map(r => String((r as { id?: unknown } | null)?.id)))) : () => true)
    if (t.length === 0) continue
    const o = s.renameSiblingClashes(file, [], list(file, local(file)).map(r => s.renameIdRefs(r, renamed)), t)
    put(file, yaml.dump(file === 'tensions.yaml' ? s.onePerReviewPair(s.mergeRecordLists([], o, t, s.mergeReview), [], t) : s.mergeRecordLists([], o, t), s.SIBLING_DUMP_OPTS))
  }
  const ignore = local('.gitignore') ?? s.GITIGNORE
  const extra = (show('.gitignore') ?? '').split('\n').filter(l => l.trim() !== '' && !ignore.split('\n').includes(l))
  put('.gitignore', extra.length > 0 ? `${ignore.trimEnd()}\n${extra.join('\n')}\n` : ignore)
  // A pack on both sides: the remote's, as after any pull.
  for (const { file } of tree) if (file.startsWith('packs/')) put(file, show(file) ?? '')

  const stamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)
  const kept = join(root, BACKUP_DIR, `before-join-${stamp}`)
  mkdirSync(kept, { recursive: true, mode: 0o700 })
  for (const file of ['engrams.yaml', ...SIBLING_STRIP_FILES]) if (existsSync(join(root, file))) copyFileSync(join(root, file), join(kept, file))
  if (existsSync(join(root, 'packs'))) cpSync(join(root, 'packs'), join(kept, 'packs'), { recursive: true })

  const records = storeRecordMap(join(root, 'engrams.yaml')) ?? new Map<string, string>()
  for (const [file, text] of write) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    atomicWrite(join(root, file), text)
  }
  recordLastWritten(join(root, 'engrams.yaml'), engrams.length)
  if (clash.renames.length > 0) {
    recordIdRenames(root, clash.renames, 'sync: this machine and the joined store held a different engram under the same id; the one from this machine was given a fresh id', { store: join(root, 'engrams.yaml'), cause: 'sync-join' })
  }
  recordStoreSync(root, records, 'sync-join')

  if (!existsSync(join(root, '.git'))) s.git(['init', '--quiet'], root)
  s.git(['fetch', '--quiet', dir, `+refs/heads/${branch}:refs/remotes/origin/${branch}`], root)
  const head = fetched
  const old = s.gitSafe(['rev-parse', '-q', '--verify', 'HEAD'], root)
  // What this machine had committed on its own stays, on a branch that is not pushed.
  if (old !== null && s.gitSafe(['merge-base', '--is-ancestor', old, head], root) === null) s.gitSafe(['branch', '--no-track', `plur-before-join-${stamp}`, old], root)
  s.git(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], root)
  s.git(['update-ref', '-m', 'plur sync --join', `refs/heads/${branch}`, head], root)
  s.git(['read-tree', head], root)
  s.git(['config', `branch.${branch}.remote`, 'origin'], root)
  s.git(['config', `branch.${branch}.merge`, `refs/heads/${branch}`], root)
  if (s.gitSafe(['remote', 'get-url', 'origin'], root) === null) s.git(['remote', 'add', 'origin', remote], root)
}

/**
 * A repository without a remote is given one that has history. Connected when
 * the two share history (a remote that was removed and is added again);
 * refused, and left unconnected, when they do not.
 */
export function connectRelated(root: string, remote: string, branch: string): void {
  s.git(['fetch', '--quiet', '--', remote, `+refs/heads/${branch}:refs/remotes/origin/${branch}`], root)
  if (s.gitSafe(['merge-base', 'HEAD', `refs/remotes/origin/${branch}`], root) === null) throw new SyncJoinNeededError(root, remote)
  const here = s.git(['rev-parse', '--abbrev-ref', 'HEAD'], root)
  if (here !== branch) s.git(['branch', '-m', branch], root)
  s.git(['config', `branch.${branch}.remote`, 'origin'], root)
  s.git(['config', `branch.${branch}.merge`, `refs/heads/${branch}`], root)
  s.git(['remote', 'add', 'origin', remote], root)
}

