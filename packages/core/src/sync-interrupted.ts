/**
 * A sync that was stopped half-way (Ctrl-C, a kill, a power cut). While it
 * takes over the remote's version it keeps a note in `.git`: the commit this
 * machine had. The next sync, or the next PLUR that opens the store for
 * writing, finds the note and puts the repository back to that commit. What was
 * saved in between is kept: it is in the work tree, in no commit, so it is
 * copied aside first and added again.
 */
import { createHash, randomUUID } from 'crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'fs'
import yaml from 'js-yaml'
import { join } from 'path'
import { atomicWrite } from './atomic-write.js'
import { BACKUP_DIR } from './backup.js'
import { mergeHeldRecords, sameEngramContent } from './engrams.js'
import { withLock } from './file-lock.js'
import { logger } from './logger.js'
import { readItems, type StoreItems } from './sync-loss.js'
import { SIBLING_STRIP_FILES, _syncInternals as s } from './sync.js'

/** Tells this process from an older one that had the same pid. */
const RUN = randomUUID()
interface Note { pid: number; run?: string; head?: string; branch?: string; aside?: string; during?: string; wrote?: Record<string, string> }
/** A function: this module and sync.ts import each other. */
const files = (): string[] => ['engrams.yaml', ...SIBLING_STRIP_FILES]

const notePath = (root: string): string => join(root, '.git', 'plur-sync-running.json')
const readNote = (root: string): Note | null => {
  if (!existsSync(notePath(root))) return null
  try { return JSON.parse(readFileSync(notePath(root), 'utf8')) as Note } catch { return { pid: 0 } }
}
export const hasInterruptedSync = (root: string): boolean => existsSync(notePath(root))
const writeNote = (root: string, note: Note): void => atomicWrite(notePath(root), JSON.stringify(note), { mode: 0o600 })

/** Run `fn` as the sync of `root`. An error ends a sync in order, so the note goes then too. */
export function asRunningSync<T>(root: string, fn: () => T): T {
  // The outermost call owns the note.
  if (!existsSync(join(root, '.git')) || readNote(root)?.run === RUN) return fn()
  writeNote(root, { pid: process.pid, run: RUN })
  try { return fn() } finally { rmSync(notePath(root), { force: true }) }
}

/** Run `fn`, which moves the repository from the commit it is on now to another one. */
export function movingFrom<T>(root: string, fn: () => T): T {
  const branch = s.gitSafe(['symbolic-ref', '--short', 'HEAD'], root)
  if (branch === null) return fn()
  writeNote(root, { pid: process.pid, run: RUN, head: s.git(['rev-parse', 'HEAD'], root), branch })
  const out = fn()
  writeNote(root, { pid: process.pid, run: RUN })
  return out
}

const hash = (text: string): string => createHash('sha256').update(text).digest('hex')

/** Note what the sync itself is about to write to a store file: if it is still that after an interruption, nothing was saved to it since. */
export function noteWrite(root: string, file: string, text: string): void {
  const note = readNote(root)
  if (note?.run === RUN && note.head) writeNote(root, { ...note, wrote: { ...note.wrote, [file]: hash(text) } })
}

const inProgress = (root: string): 'rebase' | 'merge' | null =>
  existsSync(join(root, '.git', 'rebase-merge')) || existsSync(join(root, '.git', 'rebase-apply')) ? 'rebase'
    : existsSync(join(root, '.git', 'MERGE_HEAD')) ? 'merge' : null

/** A rebase or merge PLUR did not start, in the store's repository. */
export function assertNothingInProgress(root: string): void {
  const what = inProgress(root)
  if (what === null) return
  throw new Error(`[plur] refusing to sync: the store may be unmerged: a git ${what} is under way in ${root}, and PLUR has no record of starting it.\n`
    + `To undo it: git -C ${JSON.stringify(root)} ${what} --abort\nThe files as they are now are lost with that; copy engrams.yaml first if you saved something since.`)
}

function alive(pid: number): boolean {
  if (pid === process.pid || !(pid > 0)) return false
  try { process.kill(pid, 0); return true } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM' }
}

/** Git's own lock files, left by a command that was killed. One still held by a git that outlived its sync is waited for. */
function dropGitLocks(root: string, branch: string | undefined): void {
  const until = Date.now() + 5_000
  for (const name of ['index.lock', 'HEAD.lock', 'ORIG_HEAD.lock', 'config.lock', 'packed-refs.lock', ...(branch ? [`refs/heads/${branch}.lock`, `refs/remotes/origin/${branch}.lock`] : [])]) {
    const path = join(root, '.git', name)
    for (;;) {
      let age: number
      try { age = Date.now() - statSync(path).mtimeMs } catch { break }
      if (age > 5_000 || Date.now() > until) { rmSync(path, { force: true }); break }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
    }
  }
}

const items = (root: string, rev: string | undefined): StoreItems => {
  try { return rev ? readItems(join(root, 'engrams.yaml'), s.committedFile(root, rev, 'engrams.yaml')) : new Map() } catch { return new Map() }
}
const records = (text: string | null): unknown[] => {
  try { const v = text === null ? [] : yaml.load(text); return Array.isArray(v) ? v : [] } catch { return [] }
}
const has = (list: readonly unknown[], r: unknown): boolean => list.some(x => sameEngramContent(x, r))

/**
 * Undo an interrupted sync. The caller holds the store's locks. Returns a
 * function that adds what was saved since, to be called once the records the
 * sync had set aside are back; null when there was nothing to undo.
 */
export function undoInterrupted(root: string): (() => void) | null {
  const note = readNote(root)
  if (note === null || (note.run === RUN && note.aside === undefined)) return null
  dropGitLocks(root, note.branch)
  const { head, branch } = note
  if (!head || !branch) { rmSync(notePath(root), { force: true }); return null }
  const on = s.gitSafe(['symbolic-ref', '--short', 'HEAD'], root)
  const now = s.gitSafe(['rev-parse', 'HEAD'], root)
  // It had finished moving.
  if (note.aside === undefined && on === branch && now !== head && inProgress(root) === null && s.git(['diff', '--name-only', '--diff-filter=U'], root) === '') {
    rmSync(notePath(root), { force: true })
    return null
  }
  let { aside, during } = note
  if (aside === undefined) {
    aside = join(root, BACKUP_DIR, `interrupted-sync-${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 17)}`)
    during = now ?? head
    mkdirSync(aside, { recursive: true, mode: 0o700 })
    for (const f of files()) if (existsSync(join(root, f))) copyFileSync(join(root, f), join(aside, f))
    // From here on a second interruption starts from the copies.
    writeNote(root, { ...note, aside, during })
  }
  const tip = s.gitSafe(['rev-parse', '-q', '--verify', `refs/remotes/origin/${branch}`], root) ?? undefined
  s.gitSafe(['rebase', '--quit'], root)
  s.gitSafe(['merge', '--quit'], root)
  s.git(['update-ref', `refs/heads/${branch}`, head], root)
  s.git(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], root)
  // Only the files sync carries: nothing else in the folder is git's to touch.
  s.git(['read-tree', head], root)
  const tracked = new Set(s.git(['ls-tree', '-r', '--name-only', head], root).split('\n'))
  for (const f of files()) {
    if (tracked.has(f)) s.git(['checkout-index', '-f', '--', f], root)
    else rmSync(join(root, f), { force: true })
  }
  logger.info(`[plur] an interrupted sync in ${root} was undone; the files as it left them are in ${aside}`)
  const copy = (f: string): string | null => {
    const text = existsSync(join(aside!, f)) ? readFileSync(join(aside!, f), 'utf8') : null
    return text !== null && note.wrote?.[f] === hash(text) ? null : text
  }
  return () => {
    addSaved(root, copy('engrams.yaml'), [items(root, during), items(root, head), items(root, tip)])
    for (const f of SIBLING_STRIP_FILES) {
      const here = existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : null
      const known = [...records(here), ...[during, head, tip].flatMap(rev => { try { return rev ? records(s.committedFile(root, rev, f)) : [] } catch { return [] } })]
      const extra = records(copy(f)).filter(r => !has(known, r))
      if (extra.length > 0) atomicWrite(join(root, f), yaml.dump([...records(here), ...extra], s.SIBLING_DUMP_OPTS))
    }
    rmSync(notePath(root), { force: true })
  }
}

/** Put the rows of `saved` that no commit has into the store: a changed row is merged into it, a new one added. */
function addSaved(root: string, saved: string | null, commits: StoreItems[]): void {
  let rows: StoreItems
  // Conflict markers: nothing can have been saved to such a file.
  try { rows = readItems(join(root, 'engrams.yaml'), saved) } catch { return }
  // A row the interrupted merge had given a fresh id is the one that is here under its own.
  const renamed = (id: string, row: unknown): boolean => {
    const old = /^(.+)-D[0-9a-f]{8}(?:-\d+)?$/.exec(id)?.[1]
    return old !== undefined && commits.some(c => { const x = c.get(old); return x !== undefined && sameEngramContent({ ...(x.row() as object), id }, row) })
  }
  const changed = [...rows].filter(([id, item]) => !renamed(id, item.row()) && !commits.some(c => { const x = c.get(id); return x !== undefined && (x.text !== undefined && x.text === item.text || sameEngramContent(x.row(), item.row())) }))
  if (changed.length === 0) return
  const path = join(root, 'engrams.yaml')
  const text = existsSync(path) ? readFileSync(path, 'utf8') : 'engrams: []\n'
  const doc = yaml.load(text) as { engrams: unknown[] }
  const at = new Map(doc.engrams.map((r, i) => [(r as { id?: unknown } | null)?.id, i] as const))
  const fresh: unknown[] = []
  for (const [id, item] of changed) {
    const row = item.row()
    const i = at.get(id)
    const base = commits[0].get(id)?.row()
    if (i === undefined || (base !== undefined && s.isOther(base, doc.engrams[i])) || (base === undefined && s.isOther(row, doc.engrams[i]))) fresh.push(row)
    else doc.engrams[i] = s.mergeValue(base ?? doc.engrams[i], row, doc.engrams[i])
  }
  const { held } = mergeHeldRecords(doc.engrams, fresh)
  atomicWrite(path, yaml.dump({ ...doc, engrams: [...doc.engrams, ...held] }, s.YAML_DUMP_OPTS))
}

/** On opening a store for writing: undo a sync that died. Does nothing while one runs, and leaves what fails to the next sync. */
export function recoverOnOpen(root: string): void {
  const note = readNote(root)
  if (note === null || note.run === RUN || alive(note.pid)) return
  const locked = (paths: string[], fn: () => void): void => paths.length === 0 ? fn() : withLock(join(root, paths[0]), () => locked(paths.slice(1), fn), { maxRetries: 3 })
  try {
    locked(['engrams.yaml', 'tensions.yaml', 'episodes.yaml', 'candidates.yaml'], () => s.recover(root))
  } catch (err) {
    logger.warning(`[plur] an interrupted sync in ${root} was not undone yet: ${(err as Error).message}. Run: plur sync`)
  }
}
