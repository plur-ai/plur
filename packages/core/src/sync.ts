/**
 * `plur sync`: one store, several machines, a git repository between them.
 *
 * Git never touches the live files. A sync reads them, the remote's version
 * (one commit, by its hash) and the last version both had; merges them by
 * record in memory (sync-store.ts); checks the result; builds a commit from an
 * explicit list of files in an index of its own; pushes that commit by hash;
 * and only then replaces each live file in one step, if it is still what was
 * read, and moves the branch. Stopped anywhere, every file is the old or the
 * new one, whole, and the next sync does the rest: until the branch has moved,
 * it merges from the same starting point again and gets the same result.
 *
 * What never leaves this machine stays in the live file all the while.
 */
import { newFileMode, storeFileMode } from './store-access.js'
import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'fs'
import * as yaml from 'js-yaml'
import { homedir } from 'os'
import { basename, dirname, join, relative, sep } from 'path'
import { atomicWrite } from './atomic-write.js'
import { withLock } from './file-lock.js'
import { BACKUP_DIR, recordLastWritten } from './backup.js'
import { engramStoreEntries, parseEngramEntry, recordIdRenames, SYNC_HELD_RENAME_REASON } from './engrams.js'
import { knownExtensionNames, withoutExtensionSlots } from './extensions/slots.js'
import { recordStoreSync, storeRecordMap } from './history.js'
import { isPlainObject } from './canonical-json.js'
import { hasRestrictedReaders } from './readers.js'
import { isRemoteOnlyQueued } from './remote-only-rows.js'
import { PlurError } from './errors.js'
import { isSharedScope } from './scope-util.js'
import { assertLocksHeld, LockLostError } from './store/async-lock.js'
import { assertOwnRepository, git, gitEnv, gitRaw, gitSafe, isGitRepo, repositoryProblem, SIBLING_STRIP_FILES, storeGitEnv } from './sync-git.js'
import { repairOldSync } from './sync-interrupted.js'
import { keepBeforeJoin, remoteBranch, SyncJoinNeededError } from './sync-join.js'
import { assertNoUnrecordedLoss, idOf, removedRows } from './sync-loss.js'
import { mergeValue, same } from './sync-merge.js'
import { mergeNotes, noteAuthor, NOTES_FILE, notesNotice } from './sync-notes.js'
import { authorCheck } from './sync-shared.js'
import { mergeSide, mergeStore, type StoreMerge, type StoreRules } from './sync-store.js'
import { effectiveVisibility } from './visibility.js'

export interface SyncStatus {
  initialized: boolean
  remote: string | null
  dirty: boolean
  branch: string | null
  ahead: number
  behind: number
}

/**
 * What the sync remote is for. `personal` (default): the user's own
 * backup/mirror across their machines — every non-`scope:local` engram is
 * pushed, private included. `shared`: a team-visible remote —
 * ONLY shared-family-scope, non-private engrams are pushed; personal-family and
 * private engrams never leave the machine. On both, a side record (episode,
 * candidate, tension) that names an engram outside the push set stays home too.
 */
export type SyncRemoteType = 'personal' | 'shared'

export interface SyncResult {
  action: 'initialized' | 'committed' | 'synced' | 'up-to-date'
  message: string
  remote: string | null
  files_changed: number
  /** Present when syncing to a remote — describes what the push set includes/excludes. */
  warning?: string
  /** Something to tell the user once. */
  notice?: string
  /**
   * Set when there was something to push and it did NOT reach the remote.
   * A caller that cares whether the data reached the remote must read this
   * field, not `action`.
   */
  push_error?: string
  /** Set when the remote could not be asked for its changes, so this machine may be behind. */
  fetch_error?: string
}

const GITIGNORE = `# PLUR — secrets (machine-local, NEVER synced)
config.yaml
secrets.yaml
agent-keystore.json
outbox.yaml
*.token
keys/

# PLUR — derived/cache files (regenerated automatically)
embeddings/
.embeddings-cache.json
.embeddings-cache.delta.jsonl
.embeddings-cache.vectors.bin
.embeddings-cache.json.lock
*.db
*.sqlite
store.pglite/
exchange/
embedder/
cache/

# PLUR — lock databases (always empty; they only carry a kernel lock)
*.lockdb

# PLUR — the shrink guard's mark for this machine
*.shrink

# PLUR — local backups. Machine-local by design: a snapshot is a
# whole-corpus copy INCLUDING scope:local engrams, so pushing one would leak
# exactly the engrams the scope strip exists to hold back.
backups/
*.superseded-*

# PLUR — extensions: their code, records and approvals stay on this machine.
extensions/
extensions-approved.yaml*
`

/**
 * Files that constitute the syncable engram store. ONLY these are ever staged by
 * plur sync — an explicit allowlist, so secrets (config.yaml) and machine-local
 * derived files (engrams.db, store.pglite/, exchange/) can NEVER ride along into a
 * synced repo, regardless of how the user's gitignore is (mis)configured.
 */
const SYNC_PATHS = ['engrams.yaml', 'episodes.yaml', 'candidates.yaml', 'tensions.yaml', 'packs', '.gitignore'] as const

/**
 * Secret-bearing files that must never be tracked. Untracked on every sync, so a
 * repo where an older client already committed one stops carrying it forward.
 * Includes `agent-keystore.json` (an encrypted agent key), `outbox.yaml`
 * (this machine's queue of waiting team saves), and extensions: their code,
 * records and approvals stay on this machine. (Rotating an exposed
 * token/key and purging git history remain manual, operational steps — code
 * can only stop the bleeding.)
 */
const SECRET_PATHS = ['config.yaml', 'secrets.yaml', 'agent-keystore.json', 'outbox.yaml', 'extensions-approved.yaml', 'extensions'] as const

/**
 * Files inside a pack that are syncable — an explicit ALLOWLIST, mirroring the
 * root-level SYNC_PATHS. `packs/` is force-added (`-f`) recursively, and packs come
 * from external/untrusted sources, so a denylist of secret filenames is the wrong
 * shape: it only blocks the names it enumerates, and anything it misses
 * (`.env`, `*.pem`, `id_rsa`, `credentials.yml`, `.npmrc`, …) rides into the synced
 * repo. An allowlist inverts that — ONLY the files PLUR's own `exportPack`
 * writes are staged; any other file in a pack dir (a secret, a stray asset) is
 * never staged, by construction. (`**` matches the standard `packs/<name>/…` layout
 * and any deeper nesting.)
 */
const PACK_ALLOW_NAMES = ['SKILL.md', 'engrams.yaml', 'INTEGRITY', 'metadata.json'] as const
const PROJECTED_PACK_FILE = 'packs/projected-engrams.yaml'

function hasGitCli(): boolean {
  try {
    execFileSync('git', ['--version'], { cwd: homedir(), encoding: 'utf8', timeout: 5_000 })
    return true
  } catch {
    return false
  }
}

/**
 * config.yaml says whether the remote is shared, which decides what is pushed.
 * It is this machine's own file, and one that is in the store's repository may
 * have come from the remote. Such a file does not change what kind of remote
 * this is. `configured` is what it says, if anything; the kind each sync used
 * is kept in `.git`.
 */
export function assertOwnRemoteType(root: string, configured: SyncRemoteType | undefined): void {
  assertOwnRepository(root)
  if (!isGitRepo(root)) return
  const kept = join(root, '.git', 'plur-remote-type')
  const last = existsSync(kept) ? readFileSync(kept, 'utf8') : undefined
  const now = configured ?? 'personal'
  if ((last === undefined ? now !== 'shared' && syncRemote(root) !== null : last !== now) && gitSafe(['ls-files', '--cached', '--', 'config.yaml'], root)) {
    throw new Error(`[plur] refusing to sync: config.yaml is in the git repository of the store, so it may have come from the remote, and it changes what is pushed (remote_type: ${now}).\n`
      + `Check that ${join(root, 'config.yaml')} says what you set, then run: git -C ${JSON.stringify(root)} rm --cached config.yaml`)
  }
  if (last !== now) atomicWrite(kept, now, { mode: 0o600 })
}

/** The address this store syncs with, or null. */
export function syncRemote(root: string): string | null {
  return isGitRepo(root) && repositoryProblem(root) === null ? gitSafe(['remote', 'get-url', 'origin'], root) : null
}

function countDiff(root: string, direction: 'ahead' | 'behind'): number {
  if (!gitSafe(['rev-parse', '--abbrev-ref', '@{u}'], root)) return 0
  const count = gitSafe(['rev-list', direction === 'ahead' ? '--left-only' : '--right-only', '--count', 'HEAD...@{u}'], root)
  return count ? parseInt(count, 10) : 0
}

/** `fetch: false`: from what is on disk, leaving the repository as it is. */
export function getSyncStatus(root: string, options: { fetch?: boolean } = {}): SyncStatus {
  if (!isGitRepo(root) || repositoryProblem(root) !== null) {
    return { initialized: false, remote: null, dirty: false, branch: null, ahead: 0, behind: 0 }
  }
  const remote = syncRemote(root)
  // Fetch remote state if available (ignore errors for offline)
  if (remote && options.fetch !== false) gitSafe(['fetch', 'origin', '--quiet'], root)
  // Lock databases stay on disk, and a .gitignore written before 0.25 does not name them.
  const status = gitSafe(['--no-optional-locks', 'status', '--porcelain', '--', '.', ':(exclude,glob)**/*.lockdb', ':(exclude,glob)**/*.shrink'], root)
  return {
    initialized: true,
    remote,
    dirty: status !== null && status.length > 0,
    branch: gitSafe(['rev-parse', '--abbrev-ref', 'HEAD'], root),
    ahead: countDiff(root, 'ahead'),
    behind: countDiff(root, 'behind'),
  }
}

const YAML_DUMP_OPTS = { lineWidth: 120, noRefs: true, quotingType: '"' as const }
/** As episodes.ts and tension-store.ts write their files. */
const SIBLING_DUMP_OPTS = { lineWidth: 120, noRefs: true }

/** Side files that can hold text derived from memories: a record goes to the remote only with every memory it names. */
export { SIBLING_STRIP_FILES }

/**
 * Error thrown when sync finds an engrams.yaml it cannot parse.
 *
 * Sync MUST fail loudly here rather than continue. The strip that keeps
 * `scope:local` engrams off the remote is driven by parsing this file; if a
 * parse failure disabled the strip, the verbatim blob — conflict markers,
 * private engrams and all — would be committed and pushed.
 */
export class SyncStoreUnreadableError extends PlurError {
  constructor(readonly filePath: string) {
    super(
      'sync_store_unreadable',
      `[plur] refusing to sync: cannot parse ${filePath}.\n` +
      `The scope filter that keeps private and scope:local engrams off the remote is derived from this ` +
      `file. With it unreadable, PLUR cannot tell which engrams must NOT be pushed, so continuing would ` +
      `commit the file verbatim — publishing private engrams and any conflict markers along with them.\n` +
      `Common cause: a merge conflict in engrams.yaml — look for <<<<<<< markers. If a previous sync left ` +
      `an autostash behind, your complete copy may be in 'git stash list' — check it BEFORE running ` +
      `'git stash drop' or 'git reset --hard'.\n` +
      `Fix the file, then retry.`,
    )
    this.name = 'SyncStoreUnreadableError'
  }
}

interface EngramRecord { id?: string; scope?: string; visibility?: string; readers?: unknown; [k: string]: unknown }

/**
 * Push-set predicate per remote type. `personal`: everything except
 * `scope:local` (private engrams follow the user across their own machines —
 * it is their backup). `shared`: ONLY shared-family scopes (`isSharedScope`)
 * with a non-private visibility that are not retired, not drafts and name no readers — personal-family (`local`/`global`/`user:*`/
 * `agent:*`) and private-visibility engrams are excluded by construction.
 * NOTE an engram with no visibility field counts as private
 * (`effectiveVisibility`), so a shared remote receives only engrams whose
 * visibility was set to `public` or `template` deliberately — conservative on
 * purpose, consistent with the "private stays local" write-path semantics.
 */
function pushKeep(remoteType: SyncRemoteType): (e: EngramRecord) => boolean {
  // A queued remote-only save is never committed or pushed, whatever the remote:
  // history would keep it after delivery.
  if (remoteType === 'shared') {
    // A retired row leaves the shared file: teammates lose the memory on their
    // next pull (a record deleted on either side stays deleted). A personal
    // remote below is a backup and keeps the row.
    return e => !isRemoteOnlyQueued(e) && e?.status !== 'retired' && e?.commitment !== 'draft' && isSharedScope(e?.scope ?? '') && effectiveVisibility(e) !== 'private' && !hasRestrictedReaders(e)
  }
  return e => !isRemoteOnlyQueued(e) && e?.scope !== 'local'
}

export function syncablePath(file: string): boolean {
  if (file.split('/').some(part => part === '..' || part === '.' || part === '')) return false
  if (file === PROJECTED_PACK_FILE) return true
  return file === 'packs' ? false : (SYNC_PATHS as readonly string[]).includes(file) ||
    (file.startsWith('packs/') && (PACK_ALLOW_NAMES as readonly string[]).includes(basename(file)))
}

/** path -> [mode, blob] of every file in a commit; empty for none. */
type Tree = Map<string, [mode: string, blob: string]>
export function treeOf(root: string, commit: string | null): Tree {
  if (commit === null) return new Map()
  return new Map(gitRaw(['ls-tree', '-r', '-z', commit], root).split('\0').filter(Boolean).map(line => {
    const tab = line.indexOf('\t')
    const [mode, , blob] = line.slice(0, tab).split(' ')
    return [line.slice(tab + 1), [mode, blob]] as const
  }))
}

/** A blob's content, or null for no blob. A failed read stops the sync: taken for an absent file it would become an empty store. */
function blobText(root: string, entry: [string, string] | undefined, file: string): string | null {
  if (!entry) return null
  try {
    return gitRaw(['cat-file', 'blob', entry[1]], root)
  } catch (err) {
    if (err instanceof LockLostError) throw err
    throw new Error(`[plur] sync stopped: git could not read ${file} from the store's repository (${(err as NodeJS.ErrnoException).code ?? 'git error'}). Your memories are as they were, and nothing was pushed.`)
  }
}

/** Files an older version committed and this one does not. */
const LEGACY_FILES = new Set(['.tensions-purged'])

/**
 * Refuse a remote whose new commits add or change anything but the files sync
 * carries. Nothing else would be taken over, but somebody put it there. A
 * stale extra file from an older release is not new, and does not count.
 */
function assertOnlyStoreFiles(theirs: Tree, base: Tree): void {
  const bad = [...theirs].filter(([file, [mode, blob]]) => {
    const was = base.get(file)
    if (was && was[0] === mode && was[1] === blob) return false
    return !(syncablePath(file) || LEGACY_FILES.has(file)) || (mode !== '100644' && mode !== '100755')
  }).map(([file]) => file)
  if (bad.length === 0) return
  const shown = bad.slice(0, 10).join(', ') + (bad.length > 10 ? `, … (${bad.length} paths)` : '')
  throw new Error(`[plur] refusing to pull: the sync remote contains files outside the engram store (${shown}). Only ${SYNC_PATHS.filter(p => p !== 'packs').join(', ')} and pack files are synced. Remove them from the remote, or check who can push to it.`)
}

/** Parse one version of a store file. `refuse` makes the error for one that is not what PLUR writes. */
function parseFile(root: string, file: string, text: string | null, refuse: () => Error): { top: Record<string, unknown>; rows: unknown[] } {
  if (text === null) return { top: {}, rows: [] }
  try {
    if (file !== 'engrams.yaml' && file !== PROJECTED_PACK_FILE) {
      const rows = yaml.load(text)
      // An empty list serialises as `[]`; null means the bytes said nothing.
      if (!Array.isArray(rows)) throw new Error('not a list')
      return { top: {}, rows }
    }
    // The loader's own shape rule: what PLUR cannot load is not synced either way.
    const rows = engramStoreEntries(join(root, file), text, Buffer.byteLength(text))
    // Another key beside `engrams:` is rare, and parsing a large store once more is slow.
    const raw = /^(?!engrams:)[^\s#-]/m.test(text) ? yaml.load(text) : {}
    const { engrams: _rows, ...top } = isPlainObject(raw) ? raw : {}
    return { top, rows }
  } catch {
    throw refuse()
  }
}

const readLive = (root: string, file: string): string | null => {
  try { return readFileSync(join(root, file), 'utf8') } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** The pack files sync carries, by path. */
function livePackFiles(root: string): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (dir: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.isFile()) {
        const file = relative(root, full).split(sep).join('/')
        if (syncablePath(file)) out.set(file, readFileSync(full, 'utf8'))
      }
    }
  }
  if (existsSync(join(root, 'packs'))) walk(join(root, 'packs'))
  return out
}

/** One sync's result for a set of files: what each live file and each committed file becomes (null: none). */
interface Plan {
  /** The live files as they were read. */
  read: Map<string, string | null>
  live: Map<string, string | null>
  repo: Map<string, string>
  store: StoreMerge
  /** Rows of engrams.yaml here after the sync. */
  rows: unknown[]
  keep: StoreRules['keep']
  /** Notes in a shared repository that are not about its memories. */
  otherNotes: number
  /** What was written on a machine and the result does not have: files for `backups/`, and what to call it. */
  losing: { files: Map<string, string>; names: string[] }
  /** Packs that stay out of a shared repository. */
  heldPacks: number
  /** Such packs that are in it already. */
  sentPacks: string[]
}

/** Text for `rows`: `candidates` in order, the first that says the same is used as it is, so an unchanged file keeps its bytes. */
function textFor(rows: unknown[], top: Record<string, unknown> | null, candidates: Array<{ text: string | null; rows: unknown[]; top: Record<string, unknown> }>): string {
  const want = JSON.stringify([top ?? {}, rows])
  for (const c of candidates) if (c.text !== null && (JSON.stringify([c.top, c.rows]) === want || (c.rows.length === rows.length && same(c.top, top ?? {}) && sameRecords(c.rows, rows)))) return c.text
  return top === null ? yaml.dump(rows, SIBLING_DUMP_OPTS) : yaml.dump({ ...top, engrams: rows }, YAML_DUMP_OPTS)
}

/** The same records, in any order. */
function sameRecords(a: unknown[], b: unknown[]): boolean {
  const left = new Map<string, unknown[]>()
  for (const r of a) left.set(String(idOf(r)), [...(left.get(String(idOf(r))) ?? []), r])
  return b.every(r => {
    const group = left.get(String(idOf(r)))
    const i = group?.findIndex(x => same(x, r)) ?? -1
    if (i === -1) return false
    group!.splice(i, 1)
    return true
  })
}

function makePlan(root: string, rules: StoreRules & { remote: boolean; removedThere(row: unknown): boolean; noteByMe(id: string): boolean | undefined; removeNotes: boolean }, base: Tree, theirs: Tree): Plan {
  const plan: Plan = { read: new Map(), live: new Map(), repo: new Map(), store: undefined as never, rows: [], keep: rules.keep, otherNotes: 0, losing: { files: new Map(), names: [] }, heldPacks: 0, sentPacks: [] }
  const versions = (file: string) => {
    const [b, t] = [base, theirs].map(tree => blobText(root, tree.get(file), file))
    const l = readLive(root, file)
    plan.read.set(file, l)
    const refuseRemote = (): Error => new Error(`[plur] refusing to pull: ${file} on the remote cannot be read as a PLUR file. Your memories here are as they were, and nothing was pushed.\n`
      + `Its earlier versions are in the repository: git -C ${JSON.stringify(root)} log ${git(['rev-parse', '--abbrev-ref', 'HEAD'], root)}@{u} -- ${file}`)
    const parsed = { base: parseFile(root, file, b, refuseRemote), live: parseFile(root, file, l, () => new SyncStoreUnreadableError(join(root, file))), theirs: b === t ? undefined : parseFile(root, file, t, refuseRemote) }
    return { b, l, t, base: parsed.base, live: parsed.live, theirs: parsed.theirs ?? parsed.base }
  }

  const v = versions('engrams.yaml')
  const known = rules.shared ? knownExtensionNames(root) : null
  const store = mergeStore({ base: v.base.rows, live: v.live.rows, theirs: v.theirs.rows }, { ...rules, ...(known ? { bare: row => withoutExtensionSlots(row as EngramRecord, known) } : {}) })
  plan.store = store
  const liveIds = new Set(store.live.map(idOf)), repoIds = new Set(store.repo.map(idOf))
  const before = new Set(v.base.rows.map(idOf))
  const removed = assertNoUnrecordedLoss(root, store.goneHere.filter(r => !rules.removedThere(r)), v.live.rows.filter(r => before.has(idOf(r))).length, id => liveIds.has(id), 'the pull')
  // Without a remote there is nobody to lose them for, and the check is made when one is connected.
  const sent = rules.remote ? assertNoUnrecordedLoss(root, store.goneThere, v.theirs.rows.length, id => repoIds.has(id), 'the push') : []
  if (v.l === null && v.b !== null && store.goneThere.length > 0) {
    // The file went missing, with too few memories in it for the check above: an accident, so it is put back.
    for (const r of store.goneThere) { store.live.push(r); store.repo.push(r) }
  } else removed.push(...sent)
  if (removed.length > 0) {
    plan.losing.files.set('removed.yaml', yaml.dump({ engrams: removed }, YAML_DUMP_OPTS))
    plan.losing.names.push(`removed with no record of a forget: ${some(removed.map(r => String(idOf(r))))}`)
  }
  plan.rows = store.live
  const top = mergeValue(v.base.top, v.l === null ? v.base.top : v.live.top, v.theirs.top) as Record<string, unknown>
  if (v.l !== null || v.t !== null) {
    const live = textFor(store.live, top, [{ text: v.l, ...v.live }, { text: v.t, ...v.theirs }])
    plan.live.set('engrams.yaml', live)
    // A shared remote gets rows; another key beside them is this machine's.
    plan.repo.set('engrams.yaml', textFor(store.repo, rules.shared ? v.theirs.top : top, [{ text: v.t, ...v.theirs }, { text: live, rows: store.live, top }]))
  }

  const pushed = new Set([...store.live.filter(rules.keep).map(r => String(idOf(r))), ...store.waiting])
  for (const file of SIBLING_STRIP_FILES) {
    const f = versions(file)
    if (f.l === null && f.t === null) continue
    // PLUR removes records, not these files: a missing one is an accident, and is put back.
    const rows = { base: f.base.rows, live: f.l === null ? f.base.rows : f.live.rows, theirs: f.theirs.rows }
    const notes = rules.shared && file === NOTES_FILE ? mergeNotes(rows, store, pushed, rules) : undefined
    const side = notes ?? mergeSide(file, rows, store, pushed, rules.shared)
    if (notes) plan.otherNotes = notes.others
    const live = textFor(side.live, null, [{ text: f.l, ...f.live }, { text: f.t, ...f.theirs }])
    if (f.l !== null || side.live.length > 0) plan.live.set(file, live)
    if (!notes || f.t !== null || side.repo.length > 0) plan.repo.set(file, textFor(side.repo, null, [{ text: f.t, ...f.theirs }, { text: live, rows: side.live, top: {} }]))
  }
  planPacks(root, plan, base, theirs, rules.shared)
  if (!rules.shared) {
    const pv = versions(PROJECTED_PACK_FILE)
    if (pv.l !== null || pv.t !== null) {
      const pStore = mergeStore(
        { base: pv.base.rows, live: pv.l === null ? pv.base.rows : pv.live.rows, theirs: pv.theirs.rows },
        rules,
      )
      const pLiveIds = new Set(pStore.live.map(idOf))
      const pRepoIds = new Set(pStore.repo.map(idOf))
      const pBefore = new Set(pv.base.rows.map(idOf))
      const pRemoved = assertNoUnrecordedLoss(root, pStore.goneHere.filter(r => !rules.removedThere(r)), pv.live.rows.filter(r => pBefore.has(idOf(r))).length, id => pLiveIds.has(id), 'the pull')
      const pSent = rules.remote ? assertNoUnrecordedLoss(root, pStore.goneThere, pv.theirs.rows.length, id => pRepoIds.has(id), 'the push') : []
      if (pv.l === null && pv.b !== null && pStore.goneThere.length > 0) {
        for (const r of pStore.goneThere) { pStore.live.push(r); pStore.repo.push(r) }
      } else pRemoved.push(...pSent)
      if (pRemoved.length > 0) {
        plan.losing.files.set('projected-removed.yaml', yaml.dump({ engrams: pRemoved }, YAML_DUMP_OPTS))
        plan.losing.names.push(`projected pack rows removed with no record of a forget: ${some(pRemoved.map(r => String(idOf(r))))}`)
      }
      if (pStore.conflicts.length > 0) {
        plan.losing.files.set('projected-conflicts.yaml', yaml.dump(pStore.conflicts, YAML_DUMP_OPTS))
        plan.losing.names.push(`projected pack rows changed on two machines, and one text was taken: ${some([...new Set(pStore.conflicts.map(c => c.id))])}`)
      }
      const pTop = mergeValue(pv.base.top, pv.l === null ? pv.base.top : pv.live.top, pv.theirs.top) as Record<string, unknown>
      const pLive = textFor(pStore.live, pTop, [{ text: pv.l, ...pv.live }, { text: pv.t, ...pv.theirs }])
      plan.live.set(PROJECTED_PACK_FILE, pLive)
      plan.repo.set(PROJECTED_PACK_FILE, textFor(pStore.repo, pTop, [{ text: pv.t, ...pv.theirs }, { text: pLive, rows: pStore.live, top: pTop }]))
    }
  }
  if (store.conflicts.length > 0) {
    plan.losing.files.set('conflicts.yaml', yaml.dump(store.conflicts, YAML_DUMP_OPTS))
    plan.losing.names.push(`changed on two machines, and one text was taken: ${some([...new Set(store.conflicts.map(c => c.id))])}`)
  }
  const ignore = [readLive(root, '.gitignore'), blobText(root, theirs.get('.gitignore'), '.gitignore')]
  plan.read.set('.gitignore', ignore[0])
  const lines = (ignore[0] ?? GITIGNORE).split('\n')
  const extra = (ignore[1] ?? '').split('\n').filter(l => l.trim() !== '' && !lines.includes(l))
  const text = extra.length > 0 ? `${(ignore[0] ?? GITIGNORE).trimEnd()}\n${extra.join('\n')}\n` : ignore[0] ?? GITIGNORE
  plan.live.set('.gitignore', text)
  plan.repo.set('.gitignore', ignore[1] !== null && text.split('\n').every(l => l.trim() === '' || ignore[1]!.split('\n').includes(l)) ? ignore[1] : text)
  return plan
}

const some = (names: string[]): string => names.slice(0, 5).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : '')

/** Keep what this sync does not, in a folder named by its content: the same sync again makes the same one. */
function keepLosing(root: string, plan: Plan): string | undefined {
  const { files, names } = plan.losing
  if (names.length === 0) return undefined
  const dir = join(root, BACKUP_DIR, `sync-kept-${createHash('sha256').update(JSON.stringify([...files])).digest('hex').slice(0, 12)}`)
  for (const [file, text] of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true, mode: 0o700 })
    atomicWrite(join(dir, file), text, { mode: 0o600 })
  }
  return `Sync did not keep everything. ${names.join('. ')}.${files.size > 0 ? `\nThe rest is in ${dir}` : ''}`
}

/** Said once for each such pack. */
function sentPacksNotice(root: string, packs: string[]): string | undefined {
  const told = join(root, '.git', 'plur-packs-told')
  const before = existsSync(told) ? readFileSync(told, 'utf8').split('\n') : []
  const fresh = packs.filter(p => !before.includes(p))
  if (fresh.length === 0) return undefined
  atomicWrite(told, [...before, ...fresh].join('\n'), { mode: 0o600 })
  return `The shared repository holds packs with memories that are not marked for sharing: ${some(fresh)}. If one is yours, take it out: `
    + 'move its folder out of packs/ and sync. Earlier commits, and the copies of members who have it, stay.'
}

/**
 * Does a pack hold a memory that a shared remote does not get from the store
 * either, or rows PLUR does not understand? One difference: in a pack `global`
 * is the usual scope, and means everybody who has the pack.
 */
function packStaysHere(text: string | null): boolean {
  if (text === null) return false
  try {
    const keep = pushKeep('shared')
    return (yaml.load(text) as { engrams: EngramRecord[] }).engrams.some(e => !keep(e.scope === 'global' ? { ...e, scope: 'public' } : e))
  } catch { return true }
}

/** A pack file as it counts for "changed": without ratings, what they raise (`commitment`, up to `decided`) and use. */
function packContent(file: string, text: string | null): unknown {
  if (text === null || basename(file) !== 'engrams.yaml') return text
  try {
    const { engrams, ...top } = yaml.load(text) as { engrams: unknown[] }
    return JSON.stringify([top, engrams.map(e => {
      const row = (parseEngramEntry(e) ?? e) as EngramRecord
      return { ...row, activation: 0, feedback_signals: 0, injection_count: 0, commitment: undefined, set: ['draft', 'locked'].find(c => c === row.commitment) }
    })])
  } catch { return text }
}

/**
 * Packs are taken over whole: the side that changed one. Both did: the remote's,
 * and the one here is kept aside. The packs folder gone altogether is an
 * accident, and is put back. A shared repository gets what is here only when
 * {@link packStaysHere} says nothing of it stays; else it keeps what it has.
 */
function planPacks(root: string, plan: Plan, base: Tree, theirs: Tree, shared: boolean): void {
  const here = livePackFiles(root)
  const missing = !existsSync(join(root, 'packs'))
  const blobs = new Map<string, string>()
  const text = (tree: Tree, file: string): string | null => {
    const entry = tree.get(file)
    if (entry && !blobs.has(entry[1])) blobs.set(entry[1], blobText(root, entry, file)!)
    return entry ? blobs.get(entry[1])! : null
  }
  const files = [...new Set([...here.keys(), ...theirs.keys(), ...base.keys()])].filter(
    f => f.startsWith('packs/') && f !== PROJECTED_PACK_FILE && syncablePath(f),
  )
  for (const pack of new Set(files.map(f => f.split('/').slice(0, 2).join('/')))) {
    const of = files.filter(f => f === pack || f.startsWith(`${pack}/`))
    const changedThere = of.some(f => text(theirs, f) !== text(base, f))
    const isRows = (f: string) => basename(f) === 'engrams.yaml'
    const liveOf = (f: string) => here.get(f) ?? null
    const stays = shared && of.some(f => isRows(f) && packStaysHere(liveOf(f)))
    if (stays) plan.heldPacks++
    if (shared && of.some(f => isRows(f) && packStaysHere(text(theirs, f)))) plan.sentPacks.push(pack)
    if (!stays && !missing && changedThere) {
      const changedHere = of.some(f => {
        const [b, l, t] = [text(base, f), liveOf(f), text(theirs, f)].map(x => packContent(f, x))
        return l !== b && l !== t
      })
      if (changedHere) {
        for (const f of of) if (here.has(f)) plan.losing.files.set(f, here.get(f)!)
        plan.losing.names.push(`${pack} changed on two machines, and the other one's was taken`)
      }
    }
    for (const f of of) {
      const live = liveOf(f)
      const next = !stays && (changedThere || missing) ? text(theirs, f) : live
      const repo = stays ? text(theirs, f) : next
      plan.read.set(f, live)
      plan.live.set(f, next)
      if (repo !== null) plan.repo.set(f, repo)
    }
  }
}

/** The line of a commit message that says PLUR removed this id on purpose, for the machine that pulls it. */
const REMOVED = 'plur-removed: '

/** Write a commit of exactly `files`, in an index of its own: whatever is staged in the repository stays out. */
function writeCommit(root: string, files: ReadonlyMap<string, string>, reuse: Tree, parents: string[], message: string): { commit: string; tree: string } {
  const lines = [...files].filter(([file]) => syncablePath(file)).map(([file, text]) => {
    const had = reuse.get(file)
    const blob = had && blobText(root, had, file) === text ? had[1] : git(['hash-object', '-w', '--stdin'], root, { input: text })
    return `100644 ${blob}\t${file}`
  })
  const index = join(root, '.git', `plur-sync-index-${process.pid}`)
  rmSync(index, { force: true })
  try {
    git(['update-index', '--add', '-z', '--index-info'], root, { input: lines.map(l => `${l}\0`).join(''), index })
    const tree = git(['write-tree'], root, { index })
    // The message from stdin: it can name thousands of ids.
    return { tree, commit: git(['commit-tree', tree, ...parents.flatMap(p => ['-p', p]), '-F', '-'], root, { input: message }) }
  } finally {
    rmSync(index, { force: true })
  }
}

const treeId = (root: string, commit: string): string => git(['rev-parse', `${commit}^{tree}`], root)
const contains = (root: string, commit: string, ancestor: string): boolean => gitSafe(['merge-base', '--is-ancestor', ancestor, commit], root) !== null

/** Where sync sends and gets its commits: one branch of one address. */
function address(root: string): string {
  const push = git(['remote', 'get-url', '--push', 'origin'], root)
  return push === git(['remote', 'get-url', 'origin'], root) ? 'origin' : push
}
function branchOf(root: string): string {
  const upstream = gitSafe(['rev-parse', '--abbrev-ref', '@{u}'], root)
  return upstream?.startsWith('origin/') ? upstream.slice('origin/'.length) : git(['symbolic-ref', '--short', 'HEAD'], root)
}

/**
 * The commit the remote has now, by its hash, with its content here; null for a
 * remote without that branch. Asked of the remote itself: a tracking ref can be
 * of another repository (origin was given a new address).
 */
function fetchTip(root: string, branch: string): string | null {
  for (let i = 0; ; i++) {
    const tip = git(['ls-remote', '--', address(root), `refs/heads/${branch}`], root).split('\t')[0] || null
    if (tip === null || gitSafe(['cat-file', '-e', `${tip}^{tree}`], root) !== null) return tip
    // Without a ref of its own: the tracking ref is moved at the end, if nothing is in its way.
    git(['fetch', '--quiet', '--no-tags', '--refmap=', '--', address(root), `refs/heads/${branch}`], root)
    if (gitSafe(['cat-file', '-e', `${tip}^{tree}`], root) !== null) return tip
    if (i === 3) throw new Error('the remote keeps changing')
  }
}

/**
 * Put the files of the plan in place. False when one is not what was read:
 * another program wrote it, and the caller merges again. The caller holds the
 * locks of the store's files; those of the packs are taken here.
 */
function replaceLive(root: string, plan: Plan): boolean {
  const changes = [...plan.live].filter(([file, text]) => text !== plan.read.get(file))
  const locked = (paths: string[], fn: () => boolean): boolean => paths.length === 0 ? fn() : withLock(paths[0], () => locked(paths.slice(1), fn))
  const packs = changes.map(([file]) => file).filter(file => file.startsWith('packs/'))
  // A rating changes a pack's engrams.yaml or projected-engrams.yaml under its own lock; install/removal holds the folder lock.
  const own = packs
    .filter(file => file === PROJECTED_PACK_FILE || (file.endsWith('/engrams.yaml') && plan.read.get(file) !== null))
    .map(file => join(root, file))
    .sort()
  return locked(packs.length > 0 ? [join(root, 'packs'), ...own] : [], () => putInPlace(root, plan, changes))
}

function putInPlace(root: string, plan: Plan, changes: Array<[string, string | null]>): boolean {
  for (const [file, text] of plan.read) if (readLive(root, file) !== text) return false
  // engrams.yaml last: until it is replaced, the next sync gives the same memories the same fresh ids again.
  changes.sort(([a], [b]) => Number(a === 'engrams.yaml') - Number(b === 'engrams.yaml'))
  const store = join(root, 'engrams.yaml')
  for (const [file, text] of changes) {
    // Again, for a program that takes no lock.
    if (readLive(root, file) !== plan.read.get(file)) return false
    const path = join(root, file)
    const records = file === 'engrams.yaml' ? storeRecordMap(store) : null
    if (text === null) rmSync(path, { force: true })
    else {
      mkdirSync(dirname(path), { recursive: true })
      atomicWrite(path, text, { mode: storeFileMode(existsSync(path) ? path : store) })
    }
    if (file !== 'engrams.yaml') continue
    // A sync is a PLUR write: the daily backup's shrink gate and the history know of it.
    recordLastWritten(store, plan.rows.length)
    recordStoreSync(root, records, 'sync-pull')
  }
  const files = changes.map(([file]) => file).filter(f => (SIBLING_STRIP_FILES as readonly string[]).includes(f))
  const stays = new Set(plan.rows.filter(r => !plan.keep(r)).map(idOf))
  recordIdRenames(root, plan.store.renames.filter(r => stays.has(r.to)), SYNC_HELD_RENAME_REASON, { store, cause: 'sync-pull', files })
  recordIdRenames(root, plan.store.renames.filter(r => !stays.has(r.to)), 'sync: both devices saved a different engram under the same id while offline; the one not yet pushed was given a fresh id', { store, cause: 'sync-merge', files })
  recordIdRenames(root, plan.store.split, 'duplicate id: a later, different engram in the file was given a fresh id', { store, cause: 'sync-merge' })
  return true
}

/** Lock files of a git command that was killed. A ref or a setting is written in an instant, so one this old has no owner. */
function dropStaleLocks(root: string, branch: string): void {
  for (const name of ['HEAD.lock', 'config.lock', 'index.lock', `refs/heads/${branch}.lock`, `refs/remotes/origin/${branch}.lock`]) {
    const path = join(root, '.git', name)
    try { if (Date.now() - statSync(path).mtimeMs > 10 * 60_000) rmSync(path, { force: true }) } catch { /* there is none */ }
  }
}

/**
 * Move the branch, and tell git's own index about it, for whoever looks with
 * git. A lock in the way leaves the branch where it is: the next sync starts
 * from the older common version, with the same result.
 */
function moveBranch(root: string, commit: string): void {
  if (gitSafe(['update-ref', '-m', 'plur sync', 'HEAD', commit], root) === null) return
  // An older version could commit a secret. It is not in the new commit, and not staged any more either.
  for (const secret of SECRET_PATHS) gitSafe(['rm', '-r', '--cached', '--ignore-unmatch', '--quiet', '--', secret], root)
  gitSafe(['reset', '--quiet', '--', ...SYNC_PATHS.filter(p => p !== 'packs' || existsSync(join(root, 'packs')))], root)
}

/** What the push leaves out, or sends that the user may not expect. Undefined when there is nothing noteworthy to say. */
function stripWarning(plan: Plan, remoteType: SyncRemoteType): string | undefined {
  const rows = plan.rows as EngramRecord[]
  const ids = new Set(rows.filter(pushKeep(remoteType)).map(e => e.id))
  const withheld = rows.length - rows.filter(pushKeep(remoteType)).length
  const side = [...plan.live].filter(([file]) => (SIBLING_STRIP_FILES as readonly string[]).includes(file) && !(remoteType === 'shared' && file === NOTES_FILE))
    .reduce((n, [file, text]) => n + Math.max(0, (yaml.load(text ?? '[]') as unknown[]).length - (yaml.load(plan.repo.get(file) ?? '[]') as unknown[]).length), 0)
  if (remoteType === 'shared') {
    if (withheld === 0 && side === 0 && plan.heldPacks === 0) return undefined
    const parts: string[] = []
    if (withheld > 0) parts.push(`${withheld} personal-scope, private-visibility or forgotten engram(s)`)
    if (side > 0) parts.push(`${side} candidate/tension record(s) derived from non-pushed engrams`)
    if (plan.heldPacks > 0) parts.push(`${plan.heldPacks} pack(s) with a memory that is private, unmarked, personal, a draft or for named readers`)
    const repo = new Set(plan.store.repo.map(idOf))
    const stay = rows.filter(e => !ids.has(e.id) && repo.has(e.id)).length
    return `Shared remote: pushed only shared-scope, non-private engrams — ${parts.join(' and ')} stayed local.`
      + (stay > 0 ? ` ${stay} of them, saved by someone else or by nobody known, stay in the shared repository: only the author takes a memory out of it, or a forget.` : '')
  }
  // Said in full: it is read once, when deciding whether other backups are needed.
  const local = rows.filter(e => e?.scope === 'local').length
  const privateCount = rows.filter(e => e?.scope !== 'local' && effectiveVisibility(e) === 'private').length
  const parts: string[] = []
  if (local > 0) parts.push(`${local} scope:local engram(s) are NOT pushed and are NOT backed up by sync` + (local === rows.length ? ' — this remote backs up nothing' : ''))
  if (side > 0) parts.push(`${side} episode/candidate/tension record(s) naming a non-pushed engram stayed local`)
  if (privateCount > 0) parts.push(`${privateCount} private-visibility engram(s) ARE pushed — use a private git remote`)
  if (parts.length === 0) return undefined
  return `Note: ${parts.join('. ')}. For a team remote, set sync.remote_type: shared to exclude private engrams too.`
}

/** Loose objects above this size (KiB) are packed after a sync. Git's own clean-up counts objects, and here each is a copy of the whole store. */
const LOOSE_LIMIT_KIB = 100 * 1024

/**
 * Pack the repository when its loose objects pass the limit, and drop the ones
 * nothing refers to any more (a commit that was not pushed). Best effort: a
 * sync does not fail over it.
 */
export function repackIfLarge(root: string, limitKiB = LOOSE_LIMIT_KIB): boolean {
  const size = /^size: (\d+)$/m.exec(gitSafe(['count-objects', '-v'], root) ?? '')
  if (!size || Number(size[1]) <= limitKiB) return false
  try {
    assertLocksHeld()
    const opts = { cwd: root, env: storeGitEnv(root), timeout: 10 * 60_000, stdio: 'ignore' as const }
    execFileSync('git', ['repack', '-d', '-q'], opts)
    execFileSync('git', ['prune', '--expire=1.hour.ago'], opts)
    return true
  } catch {
    return false
  }
}

export interface SyncOptions {
  remoteType?: SyncRemoteType
  /** Accepted since a shared remote was refused a private history; it gets no local history at all now. */
  freshHistory?: boolean
  /** Take this user's session notes, which versions before 0.25 sent, out of a shared repository. They stay on this machine. */
  removeNotes?: boolean
  /** Is this memory in the queue for a team server (outbox-store.ts)? Given by the caller: that module builds on this one. */
  waiting?: StoreRules['waiting']
  /** Take over a remote that has a history of its own: `true`, or a folder that already holds that history. */
  join?: boolean | string
}

const stamp = (): string => new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)

/** The caller holds the locks of the store's files. */
export function sync(root: string, remote?: string, options: SyncOptions = {}): SyncResult {
  if (!hasGitCli()) throw new Error('git is not installed. Install git to enable sync.')
  // Default `personal` mirrors everything; `shared` is an explicit opt-in.
  const remoteType: SyncRemoteType = options.remoteType ?? 'personal'
  const shared = remoteType === 'shared'
  if (options.freshHistory && !shared) {
    throw new Error('A fresh history is only for a shared remote (sync.remote_type: shared in config.yaml); a personal remote gets the whole history.')
  }
  if (options.removeNotes && !shared) throw new Error('--remove-notes is for a shared remote (sync.remote_type: shared in config.yaml); a personal remote keeps your session notes.')
  // Nothing is created, and nothing pushed, over a remote with a history this store is not part of.
  assertOwnRepository(root)
  const fresh = !isGitRepo(root)
  if (!fresh) repairOldSync(root)
  const connect = remote !== undefined && (fresh || syncRemote(root) === null)
  const theirBranch = connect ? remoteBranch(root, remote) : null
  if (fresh && theirBranch !== null && !options.join) throw new SyncJoinNeededError(root, remote!)
  // Read before anything is created: a store PLUR cannot read is refused.
  for (const file of ['engrams.yaml', ...SIBLING_STRIP_FILES]) parseFile(root, file, readLive(root, file), () => new SyncStoreUnreadableError(join(root, file)))
  if (fresh) execFileSync('git', ['init'], { cwd: root, env: gitEnv(root), stdio: 'pipe' })
  const state = { created: fresh, connecting: connect, pushed: false }
  if (!connect) return runSync(root, options, shared, state)
  const undo = (): void => {
    // Refused: the store is as unconnected as it was.
    gitSafe(['config', '--unset', 'plur.joining'], root)
    gitSafe(['remote', 'remove', 'origin'], root)
    if (fresh) rmSync(join(root, '.git'), { recursive: true, force: true })
  }
  try {
    if (theirBranch !== null) {
      const mine = gitSafe(['rev-parse', '-q', '--verify', 'HEAD'], root)
      const ref = `refs/remotes/origin/${theirBranch}`
      if (typeof options.join === 'string') git(['fetch', '--quiet', '--no-tags', '--', options.join, `+refs/heads/${theirBranch}:${ref}`], root)
      git(['fetch', '--quiet', '--no-tags', '--', remote, `+refs/heads/${theirBranch}:${ref}`], root)
      if (!options.join && (mine === null || gitSafe(['merge-base', mine, ref], root) === null)) throw new SyncJoinNeededError(root, remote)
      if (mine === null) git(['symbolic-ref', 'HEAD', `refs/heads/${theirBranch}`], root)
      else if (git(['symbolic-ref', '--short', 'HEAD'], root) !== theirBranch) git(['branch', '-m', theirBranch], root)
      track(root, theirBranch)
      // Until the first sync is through, the two histories need not be related.
      if (options.join) git(['config', 'plur.joining', 'true'], root)
    }
    // Last: a process killed before this leaves a store that is simply not connected.
    git(['remote', 'add', 'origin', remote], root)
    return runSync(root, options, shared, state)
  } catch (err) {
    if (!state.pushed) undo()
    throw err
  }
}

function track(root: string, branch: string): void {
  git(['config', `branch.${branch}.remote`, 'origin'], root)
  git(['config', `branch.${branch}.merge`, `refs/heads/${branch}`], root)
}

function runSync(root: string, options: SyncOptions, shared: boolean, state: { created: boolean; connecting: boolean; pushed: boolean }): SyncResult {
  const remoteType: SyncRemoteType = shared ? 'shared' : 'personal'
  const origin = syncRemote(root)
  const keep = pushKeep(remoteType)
  const removedHere = removedRows(root)
  const author = authorCheck(root)
  const branch = branchOf(root)
  dropStaleLocks(root, branch)
  let pulled = 0
  let committed = 0
  let pushed = false
  let aside: string | undefined
  let losing: string | undefined
  let fetchError: string | undefined
  let pushError: string | undefined

  for (let round = 0; ; round++) {
    const head = gitSafe(['rev-parse', '-q', '--verify', 'HEAD'], root)
    let tip: string | null = head
    if (origin !== null) {
      try { tip = fetchTip(root, branch) } catch (err) {
        if (err instanceof LockLostError) throw err
        fetchError = ((err as Error).message || '').trim() || 'git fetch failed'
      }
    }
    const base = head !== null && tip !== null ? gitSafe(['merge-base', head, tip], root) : null
    const joining = Boolean(options.join) || gitSafe(['config', 'plur.joining'], root) === 'true'
    if (origin !== null && head !== null && tip !== null && base === null && !joining) throw new SyncJoinNeededError(root, origin)
    const theirs = treeOf(root, tip), before = treeOf(root, base)
    if (tip !== head) assertOnlyStoreFiles(theirs, before)
    let notes: Set<string> | undefined
    const removedThere = (row: unknown): boolean => {
      notes ??= new Set(base === null || tip === null ? [] : gitRaw(['log', '--format=%B', `${base}..${tip}`], root).split('\n').filter(l => l.startsWith(REMOVED)).map(l => l.slice(REMOVED.length).trim()))
      return notes.has(String(idOf(row))) || removedHere(row) !== null
    }
    const plan = makePlan(root, { shared, keep: row => keep(row as EngramRecord), ...author, removedHere, waiting: options.waiting ?? (() => false), bare: row => row, remote: origin !== null, removedThere, noteByMe: noteAuthor(root, [base, tip]), removeNotes: options.removeNotes === true }, before, theirs)

    // Before the push: a sync stopped after it starts from the result.
    losing = keepLosing(root, plan) ?? losing

    // What a personal remote gets on top of its own history is this machine's; a shared one gets no local history.
    const ahead = head !== null && tip !== null && tip !== head && !contains(root, tip, head)
    const parents = tip === null ? (shared && origin !== null || head === null ? [] : [head]) : ahead && !shared && base !== null ? [tip, head!] : [tip]
    const removed = [...plan.store.removed].map(id => `${REMOVED}${id}`)
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ')
    const message = head === null && tip === null ? 'Initial PLUR engram store' : `plur sync ${now}${removed.length > 0 ? `\n\n${removed.join('\n')}` : ''}`
    const made = writeCommit(root, plan.repo, theirs, parents, message)
    const nothingNew = parents.length === 1 && treeId(root, parents[0]) === made.tree
    const commit = nothingNew ? parents[0] : made.commit
    const changed = nothingNew ? 0 : git(['diff-tree', '-r', '--name-only', '--no-renames', ...(tip ?? (parents.length > 0 ? head : null) ? [(tip ?? head)!, commit] : ['--root', '--no-commit-id', commit])], root).split('\n').filter(Boolean).length

    if (origin !== null && commit !== tip) {
      if (fetchError !== undefined) pushError = fetchError
      else {
        try {
          // By hash and unforced: git turns it down when the remote has moved on.
          git(['push', '--quiet', '--no-follow-tags', '--', address(root), `${commit}:refs/heads/${branch}`], root)
          pushed = state.pushed = true
          pushError = undefined
        } catch (err) {
          if (err instanceof LockLostError) throw err
          pushError = ((err as Error).message || '').trim() || 'git push failed'
          // Somebody else pushed meanwhile: start again from the fetch.
          let moved = false
          try { moved = fetchTip(root, branch) !== tip } catch { /* it does not answer: reported below */ }
          if (moved && round < 5) continue
        }
      }
    }
    if (pushError !== undefined && state.connecting) throw new Error(pushError)
    if (fetchError === undefined && tip !== null && tip !== head) pulled += Number(git(['rev-list', '--count', head === null ? tip : `${head}..${tip}`], root))
    committed += changed
    if (pushError === undefined && origin !== null) {
      gitSafe(['update-ref', `refs/remotes/origin/${branch}`, commit], root)
      if (gitSafe(['config', `branch.${branch}.merge`], root) === null) track(root, branch)
    }
    // What was pulled is taken over also when the push was turned down.
    if (joining) keepBeforeJoin(root, [...plan.read.keys()])
    if (!replaceLive(root, plan)) {
      if (round < 8) continue
      throw new Error('[plur] sync stopped: another program keeps writing to the store. Your memories are safe; run plur sync again.')
    }
    // Not on the remote: a personal store keeps the commit here; for a shared one the next sync makes it again from the files.
    const next = pushError !== undefined && shared ? tip : commit
    if (next !== null && next !== head) {
      if (head !== null && !contains(root, next, head)) {
        aside = `${joining ? 'plur-before-join' : 'plur-history'}-${stamp()}-${head.slice(0, 7)}`
        gitSafe(['branch', '--no-track', aside, head], root)
      }
      moveBranch(root, next)
    }
    if (joining) gitSafe(['config', '--unset', 'plur.joining'], root)
    return report(plan)
  }

  function report(plan: Plan): SyncResult {
    repackIfLarge(root)
    const warning = origin === null ? undefined : stripWarning(plan, remoteType)
    const notice = [losing, sentPacksNotice(root, plan.sentPacks), origin !== null && shared ? notesNotice(root, plan.otherNotes) : undefined].filter(Boolean).join('\n')
    const kept = aside?.startsWith('plur-history') ? `. The earlier history stays on this machine, on the branch ${aside}.` : ''
    const result = { remote: origin, files_changed: committed, ...(warning ? { warning } : {}), ...(notice ? { notice } : {}), ...(pushError ? { push_error: pushError } : {}), ...(fetchError ? { fetch_error: fetchError } : {}) }
    if (state.created) {
      return { action: 'initialized', message: origin === null ? 'Initialized local git repo. Call plur.sync with remote to enable cross-device sync.' : `Initialized and pushed to ${origin}`, ...result, files_changed: 0 }
    }
    if (origin === null) {
      return committed === 0
        ? { action: 'up-to-date', message: 'No changes to commit. Add a remote with await plur.sync({ remote: "..." }) to enable cross-device sync.', ...result }
        : { action: 'committed', message: `Committed ${committed} file(s) locally.`, ...result }
    }
    if (committed === 0 && pulled === 0 && !pushed && !fetchError && !pushError) return { action: 'up-to-date', message: 'Already in sync.', ...result }
    const parts: string[] = []
    if (committed > 0) parts.push(`${committed} file(s) committed`)
    if (pulled > 0) parts.push(`pulled ${pulled} remote commit(s)`)
    if (pushed && !pushError) parts.push('pushed')
    // Say it in the message too — a caller reading only the text still sees it.
    if (pushError) parts.push(`NOT pushed — ${shared ? 'your changes are' : 'the commit is'} local only`)
    if (fetchError) parts.push('the remote could not be reached, so its changes were NOT pulled')
    return { action: fetchError && !pushError ? 'committed' : 'synced', message: `${fetchError ? 'Not synced' : 'Synced'}. ${parts.join(', ')}${kept || '.'}`, ...result }
  }
}

export { storeFileMode }
