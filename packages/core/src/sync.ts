import { asRunningSync, assertNothingInProgress, movingFrom, noteWrite, undoInterrupted } from './sync-interrupted.js'
import { isPlainObject } from './plain-object.js'
import { computeContentHash } from './content-hash.js'
import { asReceived, authorCheck, knownAuthor, withLinksInside } from './sync-shared.js'
import { extensionSlotsById, knownExtensionNames, reattachExtensionSlots, withoutExtensionSlots } from './extensions/slots.js'
import { isOther, itemsOf, lostRows, readItems, withUniqueIds, type StoreItems } from './sync-loss.js'
import { execFileSync } from 'child_process'
import { homedir } from 'os'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'fs'
import * as yaml from 'js-yaml'
import { basename, join, relative } from 'path'
import { atomicWrite } from './atomic-write.js'
import { recordLastWritten } from './backup.js'
import { ENGRAM_ID_TOKEN, engramStoreEntries, freshDuplicateId, heldRecoveryPath, mergeHeldRecords, readHeldMergeRenames, readHeldRecovery, recordIdRenames, renameEngramIdRefs, sameEngramContent, SYNC_HELD_RENAME_REASON, writeHeldRecovery, type HeldFile, type IdRename } from './engrams.js'
import { recordStoreSync, storeRecordMap } from './history.js'
import { isRemoteOnlyQueued } from './remote-only-rows.js'
import { isSharedScope } from './scope-util.js'
import { connectRelated, remoteBranch, SyncJoinNeededError } from './sync-join.js'
import { escapedText, plurCommand } from './shell.js'
import { hasRestrictedReaders } from './readers.js'
import { effectiveVisibility } from './visibility.js'
import {
    GIT_COMMAND_TIMEOUT_MS,
    assertLocksHeld, LockLostError
} from './store/async-lock.js'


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
  /**
   * Set when the commit succeeded but `git push` did NOT. The local repo is
   * ahead of the remote and the engrams are not on the server.
   *
   * `action` stays `'synced'` because the local commit genuinely happened —
   * the same split used for a failed outbox flush. A caller that cares whether
   * the data reached the remote must read this field, not `action`.
   */
  push_error?: string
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

function git(args: string[], cwd: string, quiet = false): string {
  // A git command blocks the event loop for up to its 30 s timeout, so a lock
  // held around sync (Plur.sync holds the store lock) cannot heartbeat from a
  // timer. Touch it here, before each command.
  assertLocksHeld()
  // Node's default output limit is 1 MB, and `git show` prints whole store files.
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: GIT_COMMAND_TIMEOUT_MS, maxBuffer: 1 << 30, ...(quiet ? { stdio: ['ignore', 'pipe', 'pipe'] as const } : {}) }).trim()
}

function gitSafe(args: string[], cwd: string): string | null {
  try {
    return git(args, cwd)
  } catch (err) {
    if (err instanceof LockLostError) throw err
    return null
  }
}

/**
 * The content of a file in a commit (`rev`), or in the index (`rev` ''), trimmed
 * like every `git` result. Null only when git says the file is not there. A
 * read that failed for any other reason throws: taken for an absent file it
 * would become an empty store in the next commit.
 */
function committedFile(root: string, rev: string, file: string): string | null {
  try {
    return git(['show', `${rev}:${file}`], root, true)
  } catch (err) {
    const listed = git(rev === '' ? ['ls-files', '--cached', '--', file] : ['ls-tree', rev, '--', file], root)
    if (listed === '') return null
    throw new Error(`[plur] sync stopped: git could not read ${file} from ${rev === '' ? 'the index' : rev} (${(err as NodeJS.ErrnoException).code ?? 'git error'}). Your memories are as they were, and nothing was pushed.`)
  }
}

function isGitRepo(root: string): boolean {
  return existsSync(join(root, '.git'))
}

function hasGitCli(): boolean {
  try {
    execFileSync('git', ['--version'], { cwd: homedir(), encoding: 'utf8', timeout: 5_000 })
    return true
  } catch {
    return false
  }
}

/** The address this store syncs with, or null. */
/**
 * config.yaml says whether the remote is shared, which decides what is pushed.
 * It is this machine's own file, and one that is in the store's repository may
 * have come from the remote (or from a PLUR old enough to commit it). Such a
 * file does not change what kind of remote this is. `configured` is what it
 * says, if anything; the kind each sync used is kept in `.git`.
 */
export function assertOwnRemoteType(root: string, configured: SyncRemoteType | undefined): void {
  if (!isGitRepo(root)) return
  const kept = join(root, '.git', 'plur-remote-type')
  const last = existsSync(kept) ? readFileSync(kept, 'utf8') : undefined
  const now = configured ?? 'personal'
  const changed = last === undefined ? configured === 'personal' : last !== now
  if (changed && gitSafe(['ls-files', '--cached', '--', 'config.yaml'], root)) {
    throw new Error(`[plur] refusing to sync: config.yaml is in the git repository of the store, so it may have come from the remote, and it changes what is pushed (remote_type: ${now}).\n`
      + `Check that ${join(root, 'config.yaml')} says what you set, then run: git -C ${JSON.stringify(root)} rm --cached config.yaml`)
  }
  if (last !== now) atomicWrite(kept, now, { mode: 0o600 })
}

export function syncRemote(root: string): string | null {
  return isGitRepo(root) ? getRemote(root) : null
}

function getRemote(root: string): string | null {
  return gitSafe(['remote', 'get-url', 'origin'], root)
}

function isDirty(root: string): boolean {
  // Lock databases stay on disk, and a .gitignore written before 0.25 does not name them.
  const status = gitSafe(['status', '--porcelain', '--', '.', ':(exclude,glob)**/*.lockdb', ':(exclude,glob)**/*.shrink'], root)
  return status !== null && status.length > 0
}

/**
 * The remote's version a running sync works with: the full hash of the commit
 * it fetched. Everything a sync checks, takes over and compares with is this
 * commit. The tracking ref can move meanwhile (`plur status` fetches too).
 */
let pinned: { root: string; commit: string } | null = null
const upstream = (root: string): string => pinned?.root === root ? pinned.commit : '@{u}'
function pin(root: string): void {
  pinned = null
  const commit = gitSafe(['rev-parse', '-q', '--verify', '@{u}^{commit}'], root)
  if (commit) pinned = { root, commit }
}

function countDiff(root: string, direction: 'ahead' | 'behind'): number {
  const tracking = gitSafe(['rev-parse', '--abbrev-ref', '@{u}'], root)
  if (!tracking) return 0
  const flag = direction === 'ahead' ? '--left-only' : '--right-only'
  const count = gitSafe(['rev-list', flag, '--count', `HEAD...${upstream(root)}`], root)
  return count ? parseInt(count, 10) : 0
}

export function getSyncStatus(root: string): SyncStatus {
  if (!isGitRepo(root)) {
    return { initialized: false, remote: null, dirty: false, branch: null, ahead: 0, behind: 0 }
  }
  const branch = gitSafe(['rev-parse', '--abbrev-ref', 'HEAD'], root)
  const remote = getRemote(root)
  // Fetch remote state if available (ignore errors for offline)
  if (remote) gitSafe(['fetch', 'origin', '--quiet'], root)
  return {
    initialized: true,
    remote,
    dirty: isDirty(root),
    branch,
    ahead: countDiff(root, 'ahead'),
    behind: countDiff(root, 'behind'),
  }
}

/**
 * Stage exactly the engram-store files for commit. First untracks any secret a
 * previous client may have committed, then force-adds the allowlisted store files.
 * The `-f` overrides any user gitignore/excludes that would otherwise drop a real
 * engram file, WITHOUT neutralizing the user's global excludes for everything
 * else, and config.yaml/secrets are never in the pathspec so they can never be
 * staged.
 * Returns the number of files staged (added/modified/deleted).
 */
function stageStoreFiles(root: string): number {
  assertNoUnmergedStoreFiles(root)
  for (const secret of SECRET_PATHS) {
    gitSafe(['rm', '-r', '--cached', '--ignore-unmatch', '--quiet', '--', secret], root)
  }
  // A repository set up by an older version ignores neither outbox.yaml nor
  // the lock databases.
  if (gitSafe(['check-ignore', '--quiet', '--no-index', 'outbox.yaml'], root) === null) {
    try {
      mkdirSync(join(root, '.git', 'info'), { recursive: true })
      appendFileSync(join(root, '.git', 'info', 'exclude'), '\noutbox.yaml\noutbox.yaml.*\n*.lockdb\n*.shrink\n')
    } catch { /* it is outside the allowlist below either way */ }
  }
  // Root store files (allowlist), EXCEPT `packs` which is staged by its own
  // file-level allowlist below — never as a whole force-added directory.
  const present = SYNC_PATHS.filter((p) => p !== 'packs' && existsSync(join(root, p)))
  const pathspecs: string[] = [...present, ...packStorePaths(root)]
  if (pathspecs.length > 0) {
    // Only the allowlisted root files + the allowlisted pack files are staged, so
    // no secret file (root or nested in a pack) can ever ride along.
    git(['add', '-A', '-f', '--', ...pathspecs], root)
  }
  const staged = gitSafe(['diff', '--cached', '--name-only'], root)
  return staged ? staged.split('\n').filter(Boolean).length : 0
}

/**
 * Refuse to stage while any store file is unmerged: `git add -A -f` would mark it resolved and commit and push
 * the conflict markers. Checks only the store allowlist; unrelated conflicted files are not sync's business.
 */
function assertNoUnmergedStoreFiles(root: string): void {
  const unmerged = git(['diff', '--name-only', '--diff-filter=U'], root)
  if (!unmerged) return
  const conflicted = unmerged
    .split('\n')
    .map(f => f.trim())
    .filter(Boolean)
    .filter(f => SYNC_PATHS.some(p => f === p || f.startsWith(`${p}/`)))
  if (conflicted.length === 0) return
  throw new Error(
    `[plur] refusing to sync: ${conflicted.join(', ')} ${conflicted.length === 1 ? 'is' : 'are'} unmerged.\n` +
    `Staging an unmerged file would mark the conflict "resolved" with its markers still in it, and commit ` +
    `(and push) that as your engram store.\n` +
    `Resolve the conflict first. If a previous sync left an autostash behind, your complete copy may be in ` +
    `'git stash list' — check it BEFORE running 'git stash drop' or 'git reset --hard'.`,
  )
}

/**
 * The EXACT allowlisted files inside `packs/` to stage. Returns concrete
 * paths, not globs, so a `git add` pathspec can never zero-match (which is
 * fatal, e.g. "packs/<glob>/metadata.json" when no pack has one).
 * Unions on-disk files (adds/modifies) with currently-tracked ones (so a deletion
 * still stages via `-A`). Only SKILL.md / engrams.yaml / INTEGRITY / metadata.json
 * are eligible — any other file in a pack dir (a secret, a stray asset) is excluded
 * by construction.
 */
function packStorePaths(root: string): string[] {
  const packsDir = join(root, 'packs')
  if (!existsSync(packsDir)) return []
  const allow = new Set<string>(PACK_ALLOW_NAMES)
  const paths = new Set<string>()
  const stack: string[] = [packsDir]
  while (stack.length > 0) {
    const dir = stack.pop()!
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name)
      if (ent.isDirectory()) stack.push(full)
      else if (allow.has(ent.name)) paths.add(relative(root, full))
    }
  }
  // Tracked allowlisted files (so a removed pack file's deletion stages via -A).
  const tracked = gitSafe(['ls-files', '--', 'packs'], root)
  if (tracked) {
    for (const f of tracked.split('\n').filter(Boolean)) {
      if (allow.has(f.split('/').pop() ?? '')) paths.add(f)
    }
  }
  return [...paths]
}

const YAML_DUMP_OPTS = { lineWidth: 120, noRefs: true, quotingType: '"' as const }

/**
 * Sibling store files that ride along with engrams.yaml in SYNC_PATHS and can
 * embed engram-DERIVED text: `episodes.yaml` (session summaries, e.g. the
 * `plur_report_failure` episode quotes an engram's failure context),
 * `candidates.yaml` (pending contradiction pairs — legacy, no in-core writer,
 * but synced when present), and `tensions.yaml` (statement_a/statement_b are
 * verbatim snapshots of the two engrams' statements). Stripping only
 * engrams.yaml would let a `shared` remote receive private-derived text
 * through these files even though the engrams themselves were withheld.
 */
export const SIBLING_STRIP_FILES = ['episodes.yaml', 'candidates.yaml', 'tensions.yaml'] as const

/**
 * Dump options matching the sibling-file writers (episodes.ts / tension-store.ts
 * both use `{ lineWidth: 120, noRefs: true }`), so a stripped sibling blob is
 * byte-identical to what the file would contain if it only ever held the kept
 * records — the same determinism that prevents an infinite-dirty loop.
 */
const SIBLING_DUMP_OPTS = { lineWidth: 120, noRefs: true }

interface EngramRecord { id?: string; scope?: string; visibility?: string; readers?: unknown; [k: string]: unknown }

/**
 * Error thrown when sync finds an engrams.yaml it cannot parse.
 *
 * Sync MUST fail loudly here rather than continue. The strip that keeps
 * `scope:local` engrams off the remote is driven by parsing this file; if a
 * parse failure disabled the strip, the verbatim blob — conflict markers,
 * private engrams and all — would be committed and pushed.
 */
export class SyncStoreUnreadableError extends Error {
  constructor(readonly filePath: string) {
    super(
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

/**
 * Read engrams.yaml as a record list for the strip filters.
 *
 * `null` means ABSENT — there is nothing to strip and nothing to protect. It
 * never doubles as "unparseable": conflating the two would push a corrupt,
 * unstripped store. Unparseable throws.
 */
function readEngramList(root: string): { raw: unknown; list: EngramRecord[] } | null {
  const path = join(root, 'engrams.yaml')
  if (!existsSync(path)) return null
  const content = readFileSync(path, 'utf8')
  // The loader's shape rule, not a looser local copy (e.g. a bare top-level
  // array, which `parseEngramFile` refuses): sync must never strip, commit and
  // push a file PLUR itself cannot load. Anything the loader refuses, sync
  // refuses.
  let list: unknown[]
  try {
    list = engramStoreEntries(path, content, Buffer.byteLength(content))
  } catch {
    throw new SyncStoreUnreadableError(path)
  }
  return { raw: yaml.load(content), list: list as EngramRecord[] }
}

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

/**
 * Ids of the engrams this remote type actually receives — the membership set
 * the sibling-file keep-predicate checks references against. Empty when
 * engrams.yaml is absent/unparseable: with no provable push set, every
 * id-referencing sibling record is conservatively outside it.
 */
function pushIds(root: string, remoteType: SyncRemoteType): Set<string> {
  const parsed = readEngramList(root)
  if (!parsed) return new Set()
  const keep = pushKeep(remoteType)
  return new Set(
    parsed.list.filter(keep).map(e => String(e?.id ?? '')).filter(Boolean),
  )
}

/**
 * What this remote's file holds for the local rows `list`. On a shared remote a
 * teammate's memory that is withheld only here stays there as it is
 * (sync-shared.ts).
 */
function committedRows(root: string, list: readonly EngramRecord[], remoteType: SyncRemoteType): EngramRecord[] {
  const keep = pushKeep(remoteType)
  if (remoteType !== 'shared') return list.filter(keep)
  let there: StoreItems | undefined
  let mine: ((row: unknown) => boolean) | undefined
  const rows = list.flatMap(e => {
    if (keep(e)) return [e]
    if (e?.status === 'retired' || isRemoteOnlyQueued(e)) return []
    there ??= readItems(join(root, 'engrams.yaml'), agreedFile(root, 'engrams.yaml'))
    const theirs = there.get(String(e?.id ?? ''))?.row()
    if (theirs === undefined || isOther(theirs, e) || (mine ??= authorCheck(root))(theirs)) return []
    return [theirs as EngramRecord]
  })
  const ids = new Set(rows.map(e => e?.id))
  return rows.map(e => withLinksInside(e, ids) as EngramRecord)
}

/**
 * A file as this machine and the remote last agreed on it, or null. Not the
 * remote's newest: what it changed since arrives with the pull, and a new row
 * there can have the id of a memory only this machine has.
 */
function agreedFile(root: string, file: string): string | null {
  const base = gitSafe(['merge-base', 'HEAD', upstream(root)], root)
  return base ? committedFile(root, base, file) : null
}

/** Which sibling records this remote's file holds: {@link siblingKeep}, and those it has already about a memory that stays there. */
function siblingFilter(root: string, remoteType: SyncRemoteType): (file: string) => (record: unknown) => boolean {
  const list = readEngramList(root)?.list ?? []
  const keep = siblingKeep(pushIds(root, remoteType))
  if (remoteType !== 'shared') return () => keep
  const stays = siblingKeep(new Set(committedRows(root, list, remoteType).map(e => String(e?.id ?? ''))))
  return file => {
    let there: Set<string> | undefined
    const held = (): Set<string> => {
      try {
        const rows = yaml.load(agreedFile(root, file) ?? '')
        return new Set(Array.isArray(rows) ? rows.map(x => JSON.stringify(x)) : [])
      } catch { return new Set() }
    }
    return record => keep(record) || (stays(record) && (there ??= held()).has(JSON.stringify(record)))
  }
}

/**
 * Read a sibling store file as a record array (the shape episodes.ts /
 * tension-store.ts write). Returns null when absent; throws
 * {@link SyncStoreUnreadableError} when unparseable or not an array.
 */
function readSiblingList(root: string, file: string): unknown[] | null {
  const path = join(root, file)
  // ABSENT is the only "nothing to strip" answer. Unparseable and wrongly
  // shaped are refusals, matching what readEngramList does: skipping the
  // filter would leave the already force-staged blob untouched, and a
  // malformed episodes.yaml carrying text DERIVED from private engrams would
  // be pushed verbatim to a shared remote.
  if (!existsSync(path)) return null
  let raw: unknown
  try {
    raw = yaml.load(readFileSync(path, 'utf8'))
  } catch {
    throw new SyncStoreUnreadableError(path)
  }
  // An empty list serialises as `[]`; null means the bytes said nothing.
  if (raw == null) throw new SyncStoreUnreadableError(path)
  if (!Array.isArray(raw)) throw new SyncStoreUnreadableError(path)
  return raw
}

/**
 * Keep-predicate for sibling-file records: push a record only when EVERY engram id anywhere in its serialization
 * is in the push set (shape-agnostic, covers free text). Personal/private or unknown ids fail — strip-on-doubt,
 * since a false keep is a leak. Records with no engram references are kept.
 */
function siblingKeep(pushedIds: Set<string>): (record: unknown) => boolean {
  return (record: unknown) => {
    const text = JSON.stringify(record) ?? ''
    const refs = text.match(ENGRAM_ID_TOKEN)
    if (!refs) return true
    return refs.every(id => pushedIds.has(id))
  }
}

/** Count of sibling records the strip withholds for this remote type — for the sync warning. */
function droppedSiblingCount(root: string, remoteType: SyncRemoteType): number {
  const keep = siblingFilter(root, remoteType)
  let dropped = 0
  for (const file of SIBLING_STRIP_FILES) {
    const records = readSiblingList(root, file)
    if (!records) continue
    const kept = keep(file)
    dropped += records.filter(r => !kept(r)).length
  }
  return dropped
}

/**
 * Warning shown when a remote is involved: states what the push set actually
 * includes/excludes for this remote type. Returns undefined when
 * there is nothing noteworthy to say.
 */
function stripWarning(root: string, remoteType: SyncRemoteType): string | undefined {
  const parsed = readEngramList(root)
  if (remoteType === 'shared') {
    const strippedEngrams = parsed ? parsed.list.filter(e => !pushKeep('shared')(e)).length : 0
    const strippedSiblings = droppedSiblingCount(root, 'shared')
    if (strippedEngrams === 0 && strippedSiblings === 0) return undefined
    const stay = parsed ? committedRows(root, parsed.list, 'shared').length - (parsed.list.length - strippedEngrams) : 0
    const parts: string[] = []
    if (strippedEngrams > 0) parts.push(`${strippedEngrams} personal-scope, private-visibility or forgotten engram(s)`)
    if (strippedSiblings > 0) parts.push(`${strippedSiblings} episode/candidate/tension record(s) derived from non-pushed engrams`)
    return `Shared remote: pushed only shared-scope, non-private engrams — ${parts.join(' and ')} stayed local.`
      + (stay > 0 ? ` ${stay} of them, saved by someone else or by nobody known, stay in the shared repository: only the author takes a memory out of it, or a forget.` : '')
  }
  if (!parsed) return undefined
  // The personal remote does not receive all engrams: `pushKeep('personal')`
  // strips every scope:local engram, and the sensitivity guard auto-demotes
  // engrams to local, so the excluded set grows silently over time. A backup
  // warning that overstates coverage is worse than none: it is read exactly
  // once, when deciding whether other backups are needed.
  const privateCount = parsed.list.filter(
    e => e?.scope !== 'local' && effectiveVisibility(e) === 'private',
  ).length
  const localCount = parsed.list.filter(e => e?.scope === 'local').length
  const strippedSiblings = droppedSiblingCount(root, 'personal')
  const parts: string[] = []
  if (localCount > 0) {
    parts.push(
      `${localCount} scope:local engram(s) are NOT pushed and are NOT backed up by sync` +
      (localCount === parsed.list.length ? ' — this remote backs up nothing' : ''),
    )
  }
  if (strippedSiblings > 0) {
    parts.push(`${strippedSiblings} episode/candidate/tension record(s) naming a non-pushed engram stayed local`)
  }
  if (privateCount > 0) {
    parts.push(`${privateCount} private-visibility engram(s) ARE pushed — use a private git remote`)
  }
  if (parts.length === 0) return undefined
  return `Note: ${parts.join('. ')}. For a team remote, set sync.remote_type: shared to exclude private engrams too.`
}

/**
 * Replace a *staged* blob using git plumbing (hash-object + update-index) so the
 * working tree keeps everything while the commit (and therefore the remote)
 * never sees the excluded content. Must run after staging — the path is already
 * in the index, put there by stageStoreFiles.
 */
function stageBlob(root: string, relPath: string, content: string): void {
  const hash = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: root, input: content, encoding: 'utf8', timeout: 30_000,
  }).trim()
  git(['update-index', '--cacheinfo', `100644,${hash},${relPath}`], root)
}

/**
 * Strip every staged store file down to this remote type's push set: the
 * engrams.yaml scope/visibility filter plus the sibling-file
 * derived-record filter. Called on every commit path (init, commit,
 * conflict resolution) so no path can stage verbatim content.
 */
function stageStripped(root: string, remoteType: SyncRemoteType): void {
  stageStrippedEngrams(root, remoteType)
  stageStrippedSiblings(root, remoteType)
}

/**
 * Replace the *staged* engrams.yaml blob with one that keeps only the push set
 * for this remote type.
 *
 * Re-serializes with the same YAML options PLUR uses everywhere, so the
 * stripped blob is deterministic across runs — this is what prevents an
 * infinite-dirty-state loop: a sync whose only change is to a stripped engram
 * produces the identical stripped blob and therefore no new commit.
 */
function stageStrippedEngrams(root: string, remoteType: SyncRemoteType): void {
  const parsed = readEngramList(root)
  if (!parsed) return
  const { raw, list } = parsed
  const kept = committedRows(root, list, remoteType)
  // Extension slots stay on this machine when the remote is shared (EXT-10).
  const known = remoteType === 'shared' ? knownExtensionNames(root) : null
  const filtered = known ? kept.map(e => withoutExtensionSlots(e, known)) : kept
  if (filtered.length === list.length && filtered.every((e, i) => e === list[i])) return
  const out = yaml.dump({ ...(raw as object), engrams: filtered }, YAML_DUMP_OPTS)
  stageBlob(root, 'engrams.yaml', out)
}

/**
 * Replace the *staged* episodes/candidates/tensions blobs with ones that keep
 * only records derived from this remote's push set: an engram withheld from
 * the remote must also be withheld in its derived text in the sibling store
 * files. Applies to `personal` remotes too:
 * a scope:local engram never leaves the machine, so a side record naming one
 * does not either.
 */
function stageStrippedSiblings(root: string, remoteType: SyncRemoteType): void {
  const keep = siblingFilter(root, remoteType)
  for (const file of SIBLING_STRIP_FILES) {
    const records = readSiblingList(root, file)
    if (!records) continue
    const kept = records.filter(keep(file))
    if (kept.length === records.length) continue
    stageBlob(root, file, yaml.dump(kept, SIBLING_DUMP_OPTS))
  }
}

function initRepo(root: string, remoteType: SyncRemoteType): void {
  git(['init'], root)
  atomicWrite(join(root, '.gitignore'), GITIGNORE)
  stageStoreFiles(root)
  stageStripped(root, remoteType)
  git(['commit', '-m', 'Initial PLUR engram store'], root)
}

function commitChanges(root: string, remoteType: SyncRemoteType): number {
  const filesChanged = stageStoreFiles(root)
  if (filesChanged === 0) return 0
  stageStripped(root, remoteType)
  // Count changes from the STAGED tree (after stripping) vs HEAD. When the only
  // change is to a scope:local engram, the stripped blob is identical to HEAD, so
  // nothing is staged and we must NOT commit — otherwise every sync would loop
  // forever, since the working tree always differs from the stripped HEAD blob.
  const diff = gitSafe(['diff', '--cached', '--shortstat'], root)
  if (!diff || diff.length === 0) return 0
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ')
  gitMessage(['commit'], `plur sync ${now}${removalNote(root, 'HEAD')}`, root)
  // Parse "N files changed" from shortstat
  const match = diff.match(/(\d+) file/)
  return match ? parseInt(match[1], 10) : filesChanged
}

function hasConflictMarkers(root: string): boolean {
  // Check if any tracked files contain conflict markers
  const result = gitSafe(['grep', '-l', '<<<<<<<'], root)
  return result !== null && result.length > 0
}

/** A store file whose held records are set aside across the pull — see {@link HeldFile}. */
type WithheldFile = HeldFile

/**
 * Hold withheld records aside across a pull. HEAD holds the stripped store, so a working tree with withheld records
 * is permanently dirty and `git pull` would refuse; reset each such file to its staged blob, pull, then restore.
 * Nothing withheld reaches a commit.
 * CRASH SAFETY: held records are written to fsynced `.git/plur-held.json` BEFORE any reset and deleted only after
 * every record is back (`finally` does not run on signals). While it exists, readers count its records as part of
 * the store and the next sync or write restores them.
 */
function holdWithheld(root: string, remoteType: SyncRemoteType): WithheldFile[] {
  const files: WithheldFile[] = []
  const parsed = readEngramList(root)
  const candidates: Array<{ file: string; held: unknown[]; own?: unknown[]; slots?: HeldFile['slots'] }> = []
  if (parsed) {
    const keep = pushKeep(remoteType)
    const slots = remoteType === 'shared' ? extensionSlotsById(parsed.list.filter(keep), knownExtensionNames(root)) : {}
    // Rows the repository has in a version of its own: withheld here only, or with links to memories that stay here.
    const committed = remoteType === 'shared' ? new Map(committedRows(root, parsed.list, remoteType).map(e => [e?.id, e] as const)) : new Map<unknown, EngramRecord>()
    const own = parsed.list.filter(e => committed.has(e?.id) && !same(committed.get(e?.id), e))
    candidates.push({ file: 'engrams.yaml', held: parsed.list.filter(e => !keep(e) && !committed.has(e?.id)), ...(own.length > 0 ? { own } : {}), ...(Object.keys(slots).length > 0 ? { slots } : {}) })
  }
  const keepSibling = siblingFilter(root, remoteType)
  for (const file of SIBLING_STRIP_FILES) {
    const records = readSiblingList(root, file)
    const kept = keepSibling(file)
    if (records) candidates.push({ file, held: records.filter(r => !kept(r)) })
  }
  for (const { file, held, own, slots } of candidates) {
    if (held.length === 0 && !own && !slots) continue
    const staged = committedFile(root, '', file)
    if (staged === null) continue // untracked: pull cannot be blocked by it
    const saved = readFileSync(join(root, file), 'utf8')
    // gitSafe trims; compare on trimmed content.
    if (saved.trim() === staged) continue
    files.push({ file, saved, staged, held, ...(own ? { own } : {}), ...(slots ? { slots } : {}) })
  }
  if (files.length === 0) return files
  // Durable BEFORE the tree is touched: from here until the restore completes,
  // this file is the only copy of the held records.
  writeHeldRecovery(root, files, null)
  for (const f of files) git(['checkout', '--', f.file], root)
  return files
}

/** The committed blob of `file` at HEAD (trimmed, like `gitSafe`), or null when HEAD does not carry it. */
function headBlob(root: string, file: string): string | null {
  return committedFile(root, 'HEAD', file)
}

/** Replace engram-id tokens in a record by `map` (old id -> new id), everywhere in it. */
function renameIdRefs(v: unknown, map: ReadonlyMap<string, string>): unknown {
  return renameEngramIdRefs(v, map)
}

/** Held sibling records not already present verbatim in `current` — a restore may be re-run after a crash. */
function missingSiblingRecords(current: readonly unknown[], held: readonly unknown[]): unknown[] {
  return held.filter(h => !current.some(c => sameEngramContent(c, h)))
}

/**
 * Put held records back after a pull (successful, failed, or being recovered). Idempotent.
 * - File unchanged since before the hold → nothing; unchanged by the pull → saved bytes back verbatim.
 * - Changed by the pull → new file plus held records not in it; a same-id clash re-ids the held LOCAL record
 *   (never pushed, so nothing outside this machine refers to it; {@link mergeHeldRecords}), records the rename and makes held sibling references follow.
 * - Unreadable now: if HEAD carries the pulled version it is KEPT and returned `unresolved` (held records stay in
 *   the recovery file); writing pre-pull bytes would commit a revert. Only when HEAD still holds the pre-pull blob
 *   do the saved bytes go back.
 */
function restoreWithheld(root: string, files: WithheldFile[], merged: readonly IdRename[] = []): { renames: IdRename[]; rewrote: string[]; unresolved: WithheldFile[] } {
  // engrams.yaml first: its renames are applied to held sibling records.
  let ordered = [...files].sort((a, b) => Number(b.file === 'engrams.yaml') - Number(a.file === 'engrams.yaml'))
  // Renames the record merge made to COMMITTED engrams during this pull:
  // held records were written on this machine, so a reference in them to the
  // old id meant this machine's engram, which now has the new id. Every held
  // record follows, held engrams included (their relations), before anything
  // else is decided about them.
  if (merged.length > 0) {
    const map = new Map(merged.map(r => [r.from, r.to] as const))
    ordered = ordered.map(f => ({ ...f, held: f.held.map(r => renameIdRefs(r, map)) }))
  }
  const renamed = new Map<string, string>(merged.map(r => [r.from, r.to] as const))
  const allRenames: IdRename[] = []
  const rewrote: string[] = []
  const unresolved: WithheldFile[] = []
  for (const f of ordered) {
    const path = join(root, f.file)
    const current = existsSync(path) ? readFileSync(path, 'utf8') : null
    const head = headBlob(root, f.file)
    const pulledMoved = head !== f.staged
    // Not integrated → "not pulled", the saved bytes go back. Integrated but
    // unusable → keep the pull, hold the records.
    const unusable = (): void => {
      if (pulledMoved) unresolved.push(f)
      else atomicWrite(path, f.saved)
    }
    if (current === f.saved) continue
    if (current === null) {
      if (!pulledMoved || head !== null) { atomicWrite(path, f.saved); continue }
      // The pull deleted the file: keep that, but not the never-pushed records.
      atomicWrite(path, f.file === 'engrams.yaml'
        ? yaml.dump({ engrams: f.held }, YAML_DUMP_OPTS)
        : yaml.dump(f.held, SIBLING_DUMP_OPTS))
      continue
    }
    if (current.trim() === f.staged) {
      if (renamed.size > 0 && f.file !== 'engrams.yaml') {
        // The pull left this sibling alone, but it holds records naming a held
        // engram that was just re-id'd: put them back under the new id.
        let base: unknown
        try { base = yaml.load(current) } catch { base = null }
        if (Array.isArray(base)) {
          atomicWrite(path, yaml.dump([...base, ...f.held.map(r => renameIdRefs(r, renamed))], SIBLING_DUMP_OPTS))
          rewrote.push(f.file)
          continue
        }
      }
      atomicWrite(path, f.saved)
      continue
    }
    let raw: unknown
    try {
      raw = yaml.load(current)
    } catch {
      unusable()
      continue
    }
    if (f.file === 'engrams.yaml') {
      // Same shape rule as every other reader.
      let pulledOk = true
      try { engramStoreEntries(path, current, Buffer.byteLength(current)) } catch { pulledOk = false }
      if (pulledOk && raw && typeof raw === 'object' && Array.isArray((raw as any).engrams)) {
        const before = f.own ? readItems(path, f.staged) : null
        const own = new Map((f.own ?? []).map(r => [(r as { id?: unknown }).id, r] as const))
        // A row with marks of this machine's own: the pulled changes go into it, the marks stay.
        const pulled = reattachExtensionSlots(((raw as any).engrams as unknown[]).map(r => {
          const id = (r as { id?: unknown } | null)?.id
          return own.has(id) ? mergeValue(before?.get(String(id))?.row(), own.get(id), r) : r
        }), f.slots ?? {}, new Map(merged.map(r => [r.from, r.to] as const)))
        const { held, renames } = mergeHeldRecords(pulled, f.held)
        if (held.length > 0 || f.own || f.slots) atomicWrite(path, yaml.dump({ ...(raw as object), engrams: [...pulled, ...held] }, YAML_DUMP_OPTS))
        for (const r of renames) { renamed.set(r.from, r.to); allRenames.push(r) }
      } else {
        unusable()
      }
    } else if (Array.isArray(raw)) {
      const heldNow = renamed.size > 0 ? f.held.map(r => renameIdRefs(r, renamed)) : f.held
      if (renamed.size > 0 && JSON.stringify(heldNow) !== JSON.stringify(f.held)) rewrote.push(f.file)
      const missing = missingSiblingRecords(raw, heldNow)
      if (missing.length > 0) atomicWrite(path, yaml.dump([...raw, ...missing], SIBLING_DUMP_OPTS))
    } else {
      unusable()
    }
  }
  return { renames: allRenames, rewrote, unresolved }
}

/** Sync-result text for held records that are waiting on an unreadable store file. */
function heldPendingNote(root: string, unresolved: readonly WithheldFile[]): string | undefined {
  if (unresolved.length === 0) return undefined
  const n = unresolved.reduce((k, f) => k + f.held.length, 0)
  return `${unresolved.map(f => f.file).join(', ')} as pulled cannot be read, so ${n} scope:local record(s) were NOT put back: ` +
    `they are kept in ${relative(root, heldRecoveryPath(root))} (and every PLUR reader still sees them). ` +
    `The remote's version was kept, not reverted. Fix the file, then sync again to restore them.`
}

/**
 * Put back the held records of a sync that did not finish (killed, crashed, or
 * power lost between holding and restoring) — the first thing every sync does.
 * Deletes the recovery file only once everything in it is back; whatever still
 * cannot be restored (an unreadable store file) stays in it.
 */
function recoverHeld(root: string): WithheldFile[] {
  const files = readHeldRecovery(root)
  if (!files) return []
  // Killed between the record merge and the merge commit: the
  // merge is half-done (merged files in the tree, MERGE_HEAD set) and its
  // renames are not in the store yet. Abort it — the tree goes back to HEAD,
  // which is what the held records were set aside from — and let this sync
  // pull again; that pull merges and renames afresh.
  if (gitSafe(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], root) !== null) gitSafe(['merge', '--abort'], root)
  // Killed after the merge commit: its renames were saved with the held
  // records before the commit, and the held records follow them as in an
  // uninterrupted sync. Empty while a merge is still half-done.
  const merged = readHeldMergeRenames(root)
  const restored = restoreWithheld(root, files, merged)
  if (merged.length > 0) {
    recordIdRenames(root, merged, SYNC_MERGE_RENAME_REASON, { store: join(root, 'engrams.yaml'), cause: 'sync-recovery' })
  }
  if (restored.renames.length > 0) {
    recordIdRenames(root, restored.renames, SYNC_HELD_RENAME_REASON,
      { store: join(root, 'engrams.yaml'), cause: 'sync-recovery', files: restored.rewrote })
  }
  writeHeldRecovery(root, restored.unresolved)
  return restored.unresolved
}

/**
 * Sibling records as they were in the working tree BEFORE the pull, per file.
 * After a clash rename these are exactly the records whose references to the old
 * id meant the local engram: the pulled engram with that id did not exist here
 * yet. Unreadable or absent files are skipped (nothing to rewrite from).
 */
function readSiblingsBeforePull(root: string): Map<string, unknown[]> {
  const out = new Map<string, unknown[]>()
  for (const file of SIBLING_STRIP_FILES) {
    try {
      const records = readSiblingList(root, file)
      if (records) out.set(file, records)
    } catch { /* unreadable: sync refuses it elsewhere; nothing to rewrite from */ }
  }
  return out
}

/**
 * On a PERSONAL remote sibling files are committed, not held, so rewrite references to renamed local engrams in
 * sibling records that predate the pull (records the pull brought are left alone); otherwise a reference would
 * silently point at the other machine's engram. Returns the files rewritten for the caller to commit.
 */
function rewriteLocalSiblingRefs(root: string, renamed: ReadonlyMap<string, string>, before: Map<string, unknown[]>): string[] {
  const rewrote: string[] = []
  const names = (r: unknown) => (JSON.stringify(r) ?? '').match(ENGRAM_ID_TOKEN)?.some(t => renamed.has(t)) ?? false
  for (const [file, pre] of before) {
    const local = pre.filter(names)
    if (local.length === 0) continue
    let current: unknown[] | null
    try { current = readSiblingList(root, file) } catch { continue }
    if (!current) continue
    let changed = false
    const next = current.map(r => {
      if (!names(r) || !local.some(p => sameEngramContent(p, r))) return r
      changed = true
      return renameIdRefs(r, renamed)
    })
    if (changed) {
      atomicWrite(join(root, file), yaml.dump(next, SIBLING_DUMP_OPTS))
      rewrote.push(file)
    }
  }
  return rewrote
}

/** security audit 2026-11-06: refuse a pull whose incoming commits add or change anything but allowlisted regular files. */
export function assertIncomingAllowlisted(root: string): void {
  const branch = gitSafe(['rev-parse', '--abbrev-ref', 'HEAD'], root) || 'main'
  const ref = pinned?.root === root ? pinned.commit : `origin/${branch}`
  if (gitSafe(['rev-parse', '-q', '--verify', ref], root) === null) return // nothing fetched for this branch
  // Only what the incoming commits ADD or CHANGE is checked, so a remote that
  // already carries a stale extra file from an older release keeps syncing.
  // With no HEAD yet, everything is incoming: diff against the empty tree.
  const range = gitSafe(['rev-parse', '-q', '--verify', 'HEAD'], root) !== null ? ['HEAD...' + ref] : ['4b825dc642cb6eb9a060e54bf8d69288fbee4904', ref]
  const raw = gitSafe(['diff', '--raw', '-z', '--no-renames', '--diff-filter=AMT', ...range], root)
  if (raw === null) throw new Error('[plur] refusing to pull: could not list what the sync remote would change')
  const rootFiles = new Set<string>(SYNC_PATHS.filter(p => p !== 'packs'))
  const packNames = new Set<string>(PACK_ALLOW_NAMES)
  const bad: string[] = []
  const parts = raw.split('\0').filter(Boolean)
  // --raw -z: ":<old mode> <new mode> <old sha> <new sha> <status>" NUL "<path>" NUL
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const mode = parts[i].slice(1).split(' ')[1]
    const file = parts[i + 1]
    const allowedPath = rootFiles.has(file) ||
      (file.startsWith('packs/') && !file.split('/').some(seg => seg === '..' || seg === '') && packNames.has(basename(file)))
    if (!allowedPath || (mode !== '100644' && mode !== '100755')) bad.push(file)
  }
  if (bad.length > 0) {
    const shown = bad.slice(0, 10).join(', ') + (bad.length > 10 ? `, … (${bad.length} paths)` : '')
    throw new Error(`[plur] refusing to pull: the sync remote contains files outside the engram store (${shown}). Only ${[...rootFiles].join(', ')} and pack files are synced. Remove them from the remote, or check who can push to it.`)
  }
}

/**
 * The owner's own files beside the store (config.yaml, folders.yaml, keys …),
 * as they are before a pull. The returned check puts back any the pull changed,
 * takes out any it added, and refuses the pull.
 */
function ownFiles(root: string): () => void {
  const carried = new Set<string>(SYNC_PATHS)
  const read = () => new Map(readdirSync(root, { withFileTypes: true })
    .filter(f => f.isFile() && /\.(ya?ml|json)$/.test(f.name) && !carried.has(f.name))
    .map(f => [f.name, readFileSync(join(root, f.name))] as const))
  const before = read()
  const head = git(['rev-parse', 'HEAD'], root)
  return () => {
    const came = (gitSafe(['diff', '--name-only', '--no-renames', '--diff-filter=AMT', head, 'HEAD'], root) ?? '').split('\n').filter(f => f !== '' && !syncablePath(f))
    if (came.length === 0) return
    git(['reset', '--quiet', '--hard', head], root)
    for (const [name, bytes] of before) atomicWrite(join(root, name), bytes, { mode: 0o600 })
    throw new Error(`[plur] refusing to pull: it changed files outside the engram store (${came.slice(0, 10).join(', ')}). They are as they were before.`)
  }
}

/** @returns whether the pull integrated, the sibling files rewritten after a clash rename (to commit), and held files still waiting. */
function pullRebase(root: string, remoteType: SyncRemoteType): { ok: boolean; rewroteSiblings: string[]; unresolved: WithheldFile[] } {
  const before = readSiblingsBeforePull(root)
  // What the store held before the pull, so the memories it changes are named
  // in history (recordStoreSync).
  const recordsBefore = storeRecordMap(join(root, 'engrams.yaml'))
  const shared = remoteType === 'shared' ? sharedBefore(root) : null
  const settings = ownFiles(root)
  const held = holdWithheld(root, remoteType)
  let ok = false
  let repaired = false
  let restored: { renames: IdRename[]; rewrote: string[]; unresolved: WithheldFile[] } = { renames: [], rewrote: [], unresolved: [] }
  const mergeRenames: IdRename[] = []
  try {
    ok = pullRebaseClean(root, remoteType, mergeRenames, shared)
    settings()
    if (ok && shared) repaired = receiveShared(root, shared)
  } finally {
    // On a throw from the restore the recovery file stays: the next sync or
    // store write finishes the job.
    restored = restoreWithheld(root, held, mergeRenames)
  }
  let committed: string[] = repaired ? ['engrams.yaml'] : []
  if (restored.renames.length > 0) {
    const renamed = new Map(restored.renames.map(r => [r.from, r.to] as const))
    committed.push(...rewriteLocalSiblingRefs(root, renamed, before))
    const files = [...new Set([...restored.rewrote, ...committed])]
    recordIdRenames(root, restored.renames, SYNC_HELD_RENAME_REASON, { store: join(root, 'engrams.yaml'), cause: 'sync-pull', files })
  }
  // LAST: only now is every held record back (or still in the file, if unresolved).
  if (held.length > 0) writeHeldRecovery(root, restored.unresolved)
  recordStoreSync(root, recordsBefore, 'sync-pull')
  return { ok, rewroteSiblings: committed, unresolved: restored.unresolved }
}

/**
 * @param mergeRenames receives the engram renames the record merge made, so the
 *   caller can carry them into the records held aside for privacy.
 */
function pullRebaseClean(root: string, remoteType: SyncRemoteType, mergeRenames: IdRename[], shared: SharedBefore | null): boolean {
  // The commit that was fetched and checked, not a ref: no second fetch. A
  // dirty tree is a write from outside the lock; the caller commits it.
  const commit = upstream(root)
  const result = gitSafe(['-c', 'rebase.autoStash=false', 'rebase', '--no-fork-point', commit], root)
  if (result !== null) return true
  // Rebase conflict — abort and try merge
  gitSafe(['rebase', '--abort'], root)
  // `--no-commit`: the merge stops before committing, clean or conflicted, so
  // the store files can be merged as records before anything is
  // committed. Git merges YAML line by line, so two devices that each saved a
  // memory offline both append to the end of engrams.yaml and always conflict;
  // and a "clean" line merge can still put two different engrams under one id.
  const mergeResult = gitSafe(['-c', 'merge.autoStash=false', 'merge', '--ff', '--no-commit', '--no-edit', commit], root)
  if (gitSafe(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], root) !== null) {
    let renames: IdRename[]
    const split: IdRename[] = []
    try {
      renames = mergeStoreRecords(root, split)
    } catch (err) {
      gitSafe(['merge', '--abort'], root)
      throw err
    }
    if (hasConflictMarkers(root)) {
      gitSafe(['merge', '--abort'], root)
      throw new Error('Sync conflict: YAML files have merge conflicts that require manual resolution. Your local changes are preserved.')
    }
    // The renames are saved with the held records BEFORE the
    // commit, so a process killed the moment the commit exists still has them
    // on restart (`recoverHeld`). They take effect only once MERGE_HEAD is gone.
    const heldNow = renames.length > 0 ? readHeldRecovery(root) : null
    if (heldNow && heldNow.length > 0) writeHeldRecovery(root, heldNow, renames)
    if (shared) receiveShared(root, shared)
    stageStoreFiles(root)
    // Stripped like every other commit: scope:local engrams never ride into the remote on a merge.
    stageStripped(root, remoteType)
    const merged = gitSafe(['commit', '--no-edit', '-m', 'plur sync: merged both devices\' changes'], root)
    if (merged === null) {
      if (heldNow && heldNow.length > 0) writeHeldRecovery(root, heldNow, null)
      gitSafe(['merge', '--abort'], root)
      return false
    }
    mergeRenames.push(...renames)
    if (renames.length > 0) {
      recordIdRenames(root, renames, SYNC_MERGE_RENAME_REASON, { store: join(root, 'engrams.yaml'), cause: 'sync-merge' })
    }
    if (split.length > 0) {
      recordIdRenames(root, split, 'duplicate id: a later, different engram in the file was given a fresh id', { store: join(root, 'engrams.yaml'), cause: 'sync-merge' })
    }
    return countDiff(root, 'behind') === 0
  }
  // No merge was started: git refused before touching a file, because a store
  // file was written meanwhile, or because it could not reach the remote. Not
  // a conflict. The caller commits such a write and pulls again.
  return mergeResult !== null
}

/** What this machine had committed before a pull from a shared remote. */
interface SharedBefore { rows: StoreItems; tensions: ReadonlySet<string> }
function sharedBefore(root: string): SharedBefore {
  let tensions: unknown
  try { tensions = yaml.load(headBlob(root, 'tensions.yaml') ?? '') } catch { tensions = null }
  return { rows: readItems(join(root, 'engrams.yaml'), headBlob(root, 'engrams.yaml')), tensions: new Set(Array.isArray(tensions) ? tensions.map(t => JSON.stringify(t)) : []) }
}

/** Leave out what a pull from a shared remote brought and PLUR does not write there ({@link asReceived}). True when something was changed. */
function receiveShared(root: string, before: SharedBefore): boolean {
  const parsed = readEngramList(root)
  if (!parsed) return false
  const ids = new Set(parsed.list.map(e => String(e?.id ?? '')))
  let changed = false
  const rows = parsed.list.flatMap(e => {
    const prior = before.rows.get(String(e?.id ?? ''))?.row()
    if (prior !== undefined && same(prior, e)) return [e]
    const fixed = asReceived(e, prior !== undefined && isOther(prior, e) ? undefined : prior, ids)
    if (fixed !== undefined && same(fixed, e)) return [e]
    changed = true
    return fixed === undefined ? [] : [fixed]
  })
  if (changed) {
    const text = yaml.dump({ ...(parsed.raw as object), engrams: rows }, YAML_DUMP_OPTS)
    noteWrite(root, 'engrams.yaml', text)
    atomicWrite(join(root, 'engrams.yaml'), text)
  }
  const tensions = readSiblingList(root, 'tensions.yaml')
  const inside = siblingKeep(new Set(rows.map(e => String((e as EngramRecord)?.id ?? ''))))
  const kept = tensions?.filter(t => before.tensions.has(JSON.stringify(t)) || inside(t))
  if (!tensions || !kept || kept.length === tensions.length) return changed
  atomicWrite(join(root, 'tensions.yaml'), yaml.dump(kept, SIBLING_DUMP_OPTS))
  return true
}

/** Loose objects above this size (KiB) are packed after a sync. Git's own clean-up counts objects, and here each is a copy of the whole store. */
const LOOSE_LIMIT_KIB = 100 * 1024

/**
 * Pack the repository when its loose objects pass the limit, and drop the ones
 * nothing refers to any more (a staged version a privacy filter replaced).
 * Best effort: a sync does not fail over it.
 */
export function repackIfLarge(root: string, limitKiB = LOOSE_LIMIT_KIB): boolean {
  const size = /^size: (\d+)$/m.exec(gitSafe(['count-objects', '-v'], root) ?? '')
  if (!size || Number(size[1]) <= limitKiB) return false
  try {
    assertLocksHeld()
    const opts = { cwd: root, timeout: 10 * 60_000, stdio: 'ignore' as const }
    execFileSync('git', ['repack', '-d', '-q'], opts)
    execFileSync('git', ['prune', '--expire=1.hour.ago'], opts)
    return true
  } catch {
    return false
  }
}

/** Set to 1 to let one sync take over a removal of many memories that nothing records. */
const ACCEPT_REMOVALS_ENV = 'PLUR_SYNC_ACCEPT_REMOVALS'

/**
 * Refuse a sync that would drop more than a tenth of `side`'s memories without
 * a record of their removal. Recorded: the memory was forgotten (its row says
 * so, or this machine compacted it away), or it was a team write waiting to be
 * delivered. Anything else is how a store looks that another machine emptied
 * by mistake.
 */
function assertNoUnrecordedLoss(root: string, side: StoreItems, kept: StoreItems, what: string): void {
  if (process.env[ACCEPT_REMOVALS_ENV] === '1') return rmSync(lossesPath(root), { force: true })
  let lost = lostRows(side, kept).filter(r => {
    const e = r as { status?: unknown; structured_data?: { _outbox?: unknown } } | null
    return e?.status !== 'retired' && !e?.structured_data?._outbox
  })
  if (lost.length === 0) return
  const recorded = recordedRemovals(root)
  lost = lost.filter(r => !recorded(r))
  if (lost.length === 0) return
  // Added up over the syncs since the last accepted removal: two at a time would empty a small store.
  const earlier = readLosses(root).filter(id => !kept.has(id))
  const gone = new Set([...earlier, ...lost.map(r => String((r as { id?: unknown } | null)?.id))])
  const size = side.size + earlier.filter(id => !side.has(id)).length
  if (gone.size <= Math.max(2, size / 10)) return atomicWrite(lossesPath(root), JSON.stringify([...gone]), { mode: 0o600 })
  throw new Error(
    `[plur] sync stopped: ${what} would remove ${gone.size} of ${size} memories${earlier.length > 0 ? ` (${earlier.length} of them went in earlier syncs)` : ''}, and nothing records that they were forgotten. ` +
    `PLUR 0.22.0 to 0.24.1 could empty a store larger than 1 MB this way. Your memories here are as they were, and nothing was pushed.\n` +
    `The earlier versions are in the git history of the store and in its backups/ folder on each machine. ` +
    `If the removal is intended, run the sync once with ${ACCEPT_REMOVALS_ENV}=1.`,
  )
}

const lossesPath = (root: string): string => join(root, '.git', 'plur-sync-removals.json')
function readLosses(root: string): string[] {
  try {
    const ids = JSON.parse(readFileSync(lossesPath(root), 'utf8')) as unknown
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : []
  } catch { return [] }
}

/** The line of a commit message that says PLUR removed this id on purpose, for the machine that pulls it. */
const REMOVED = 'plur-removed: '

/** Is the removal of a row on record: compacted on this machine, or named by a commit one side has and the other does not? */
function recordedRemovals(root: string): (row: unknown) => boolean {
  const compacted = compactedRows(root)
  const log = gitSafe(['log', '--format=%B', `HEAD...${upstream(root)}`], root) ?? ''
  const named = new Set(log.split('\n').filter(l => l.startsWith(REMOVED)).map(l => l.slice(REMOVED.length).trim()))
  return row => named.has(String((row as { id?: unknown } | null)?.id)) || compacted(row)
}

/** Was this memory compacted away here? An id can be given out again, so the event has to be about the same memory. */
function compactedRows(root: string): (row: unknown) => boolean {
  type Removed = { content_hash?: string; created_at?: string; at: string }
  const byId = new Map<string, Removed[]>()
  const dir = join(root, 'history')
  for (const name of existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.jsonl')) : []) {
    for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
      if (!line.includes('"store_compacted"')) continue
      try {
        const { data, timestamp } = JSON.parse(line) as { timestamp: string; data: { engram_ids: string[]; removed?: Array<{ id: string } & Omit<Removed, 'at'>> } }
        const details = new Map((data.removed ?? []).map(r => [r.id, r] as const))
        for (const id of data.engram_ids) byId.set(id, [...(byId.get(id) ?? []), { content_hash: details.get(id)?.content_hash, created_at: details.get(id)?.created_at, at: timestamp }])
      } catch { /* a torn line */ }
    }
  }
  return row => {
    const r = row as { id?: unknown; statement?: unknown; created_at?: unknown } | null
    return (byId.get(String(r?.id)) ?? []).some(c => {
      if (c.content_hash === undefined && c.created_at === undefined) return typeof r?.created_at !== 'string' || r.created_at <= c.at
      return (c.created_at !== undefined && c.created_at === r?.created_at) || (typeof r?.statement === 'string' && c.content_hash === computeContentHash(r.statement))
    })
  }
}

/** For the message of a commit on top of `rev`: the memories the staged store drops on purpose. They are still here (forgotten, or kept off this remote), or were compacted. */
function removalNote(root: string, rev: string): string {
  const path = join(root, 'engrams.yaml')
  if (gitSafe(['rev-parse', '-q', '--verify', rev], root) === null) return ''
  const before = committedFile(root, rev, 'engrams.yaml'), after = committedFile(root, '', 'engrams.yaml')
  if (before === null || before === after) return ''
  let lost: unknown[]
  try { lost = lostRows(readItems(path, before), readItems(path, after)) } catch { return '' }
  if (lost.length === 0) return ''
  const here = itemsOf(readEngramList(root)?.list ?? [])
  const compacted = compactedRows(root)
  const ids = lost.filter(r => {
    const held = here.get(String((r as { id?: unknown } | null)?.id))?.row()
    return held !== undefined ? !isOther(r, held) : compacted(r)
  }).map(r => `${REMOVED}${String((r as { id?: unknown }).id)}`)
  return ids.length > 0 ? `\n\n${ids.join('\n')}` : ''
}

/** A git command that reads its commit message from stdin: it can name thousands of ids. */
function gitMessage(args: string[], message: string, cwd: string): string {
  assertLocksHeld()
  return execFileSync('git', [...args, '-F', '-'], { cwd, input: message, encoding: 'utf8', timeout: GIT_COMMAND_TIMEOUT_MS }).trim()
}

/** {@link assertNoUnrecordedLoss} for what a pull is about to bring, before it touches a file: a pull without a merge takes it over as it is. */
function assertIncomingKeepsStore(root: string): void {
  const file = 'engrams.yaml'
  const ours = committedFile(root, 'HEAD', file)
  const theirs = committedFile(root, upstream(root), file)
  if (ours === null || ours === theirs) return
  const base = gitSafe(['merge-base', 'HEAD', upstream(root)], root)
  let theirItems: StoreItems
  // Unreadable there: refused by the merge and the readers, as before.
  try { theirItems = readItems(join(root, file), theirs) } catch { return }
  const inBase = readItems(join(root, file), base ? committedFile(root, base, file) : null)
  assertNoUnrecordedLoss(root, new Map([...readItems(join(root, file), ours)].filter(([id]) => inBase.has(id))), theirItems, 'the pull')
}

/**
 * {@link assertNoUnrecordedLoss} for what a push would take from the remote:
 * the memories the remote and this machine last agreed on, against the store
 * here. The file is read, not the commit: a memory this remote does not
 * receive (private, say, on a shared one) is still there.
 */
function assertPushKeepsStore(root: string): void {
  const path = join(root, 'engrams.yaml')
  const agreed = agreedFile(root, 'engrams.yaml')
  const here = existsSync(path) ? readFileSync(path, 'utf8') : null
  if (agreed === null || agreed === here?.trim()) return
  let before: StoreItems, now: StoreItems
  // An unreadable store here is refused by the commit; one committed earlier says nothing about what is lost.
  try { before = readItems(path, agreed); now = readItems(path, here) } catch { return }
  assertNoUnrecordedLoss(root, before, now, 'the push')
}

const SYNC_MERGE_RENAME_REASON =
  'sync: both devices saved a different engram under the same id while offline; the one not yet pushed was given a fresh id'

const UNMERGEABLE = 'Sync conflict: YAML files have merge conflicts that require manual resolution. Your local changes are preserved.'

/** Equality on parsed YAML values, key order ignored. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return sameEngramContent(a, b)
}

/** Most private first. A row without a mark is treated as private, but says less than `private` does. */
const MARKS = ['private', undefined, 'template', 'public']

/**
 * Who both sides let read. Nobody in common leaves the author, or this
 * machine's list when no author is known: somebody can read it in every case.
 * A value PLUR does not know is kept, for the version that does.
 */
function narrowerReaders(ours: unknown, theirs: unknown, author: boolean): unknown {
  type R = { mode?: unknown; principals?: unknown; roles?: unknown } | undefined
  const [o, t] = [ours, theirs] as R[]
  const open = (r: R) => r === undefined || r?.mode === 'scope'
  if (!author && o?.mode === 'author') return theirs
  if (!author && t?.mode === 'author') return ours
  if (open(o)) return theirs ?? ours
  if (open(t)) return ours
  if (o?.mode !== 'named') return ours
  if (t?.mode !== 'named') return theirs
  const both = (k: 'principals' | 'roles') => (Array.isArray(o[k]) ? o[k] as unknown[] : []).filter(x => Array.isArray(t[k]) && (t[k] as unknown[]).includes(x))
  const principals = both('principals'), roles = both('roles')
  if (principals.length + roles.length === 0) return author ? { mode: 'author' } : ours
  return { mode: 'named', ...(principals.length > 0 ? { principals } : {}), ...(roles.length > 0 ? { roles } : {}) }
}

/**
 * Three-way merge of one value both devices changed. Unchanged on one side →
 * the other side's change. Changed on both:
 * - `status`: a retirement wins (a forgotten or superseded memory stays so);
 * - `visibility`, `readers`: the more private value;
 * - lists: union, minus what either side removed (a link added on either
 *   device survives);
 * - objects: merged key by key;
 * - numbers: the larger (counters only grow);
 * - anything else: this device's value.
 * `undefined` means the key is absent.
 */
function mergeValue(base: unknown, ours: unknown, theirs: unknown, key?: string, author = false): unknown {
  if (same(ours, theirs)) return ours
  if (same(ours, base)) return theirs
  if (same(theirs, base)) return ours
  if (key === 'status' && (ours === 'retired' || theirs === 'retired')) return 'retired'
  // A mark PLUR does not know is treated as private, so it is kept.
  if (key === 'visibility') return [ours, theirs].find(v => !MARKS.includes(v as string)) ?? MARKS.find(v => v === ours || v === theirs)
  if (key === 'readers') return narrowerReaders(ours, theirs, author)
  if (Array.isArray(ours) && Array.isArray(theirs)) {
    const b = Array.isArray(base) ? base : []
    const has = (list: unknown[], v: unknown) => list.some(x => same(x, v))
    const removed = (v: unknown) => has(b, v) && (!has(ours, v) || !has(theirs, v))
    const out = ours.filter(v => !removed(v))
    for (const v of theirs) if (!removed(v) && !has(out, v)) out.push(v)
    return out
  }
  if (isPlainObject(ours) && isPlainObject(theirs)) {
    const b = isPlainObject(base) ? base : {}
    const out: Record<string, unknown> = {}
    for (const k of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
      const v = mergeValue(b[k], ours[k], theirs[k], k, knownAuthor(ours) !== undefined)
      if (v !== undefined) out[k] = v
    }
    return out
  }
  if (typeof ours === 'number' && typeof theirs === 'number') return Math.max(ours, theirs)
  // Removed on one side, changed on the other: the removal was deliberate.
  if (ours === undefined || theirs === undefined) return undefined
  return ours
}

/**
 * Three-way merge of two record lists, matched by `id` (or, for a record
 * without one, by its content). The result follows the remote's order, then
 * this device's additions. A record deleted on either side stays deleted.
 * Records both sides added under one id are merged field by field — for
 * engrams, {@link renameLocalClashes} has already split genuine clashes apart.
 */
function mergeRecordLists(
  base: unknown[], ours: unknown[], theirs: unknown[],
  mergeOne: (base: unknown, ours: unknown, theirs: unknown) => unknown = mergeValue,
): unknown[] {
  const keyOf = (r: unknown): string => {
    const id = (r as { id?: unknown } | null)?.id
    return typeof id === 'string' ? `id:${id}` : `content:${JSON.stringify(r) ?? ''}`
  }
  const index = (list: unknown[]) => {
    const m = new Map<string, unknown>()
    for (const r of list) {
      const k = keyOf(r)
      // Two different records under one id: both are kept.
      m.set(m.has(k) && !same(m.get(k), r) ? `${k} ${JSON.stringify(r)}` : k, r)
    }
    return m
  }
  const b = index(base), o = index(ours), t = index(theirs)
  const out: unknown[] = []
  const seen = new Set<string>()
  for (const [k, rt] of t) {
    seen.add(k)
    const inBase = b.has(k), inOurs = o.has(k)
    if (inBase && !inOurs) continue // this device deleted it
    if (!inOurs) { out.push(rt); continue }
    const merged = mergeOne(inBase ? b.get(k) : undefined, o.get(k), rt)
    if (merged !== undefined) out.push(merged)
  }
  for (const [k, ro] of o) {
    if (seen.has(k)) continue
    if (b.has(k)) continue // the other device deleted it
    out.push(ro)
  }
  return out
}

/**
 * Engrams both sides added under one id with different content (each device
 * mints `max(same-day suffix)+1`). The local one was never pushed — the merge
 * base predates it — so it takes a fresh id, and every reference to it on
 * this side follows (keep both, rename one).
 */
function renameLocalClashes(
  base: unknown[], ours: unknown[], theirs: unknown[], isSame: (theirs: unknown, ours: unknown) => boolean = sameEngramContent,
): { ours: unknown[]; renames: IdRename[] } {
  const idOf = (r: unknown) => (r as { id?: unknown } | null)?.id
  const baseIds = new Set(base.map(idOf).filter((x): x is string => typeof x === 'string'))
  const theirsById = new Map<string, unknown>()
  for (const r of theirs) { const id = idOf(r); if (typeof id === 'string') theirsById.set(id, r) }
  const taken = new Set<string>([...baseIds, ...theirsById.keys()])
  for (const r of ours) { const id = idOf(r); if (typeof id === 'string') taken.add(id) }
  const map = new Map<string, string>()
  const renames: IdRename[] = []
  for (const r of ours) {
    const id = idOf(r)
    if (typeof id !== 'string' || baseIds.has(id) || !theirsById.has(id)) continue
    if (isSame(theirsById.get(id), r)) continue
    const to = freshDuplicateId(id, r, taken)
    taken.add(to)
    map.set(id, to)
    renames.push({ from: id, to })
  }
  if (map.size === 0) return { ours, renames }
  return { ours: ours.map(r => renameIdRefs(r, map)), renames }
}

/**
 * Sibling records (reviews, episodes, candidates) both sides added under one id with different content. Review ids
 * are a per-day sequence, so offline devices mint the same id for different reviews; a field merge would lose one.
 * Same rule as engrams: keep both, rename one (nothing refers to sibling ids). A review of the SAME engram pair is
 * one review, merged by {@link mergeReview} keeping the furthest lifecycle state.
 */
function renameSiblingClashes(file: string, base: unknown[], ours: unknown[], theirs: unknown[]): unknown[] {
  const idOf = (r: unknown) => (r as { id?: unknown } | null)?.id
  const pairOf = reviewPairOf
  const baseIds = new Set(base.map(idOf).filter((x): x is string => typeof x === 'string'))
  const theirsById = new Map<string, unknown>()
  for (const r of theirs) { const id = idOf(r); if (typeof id === 'string') theirsById.set(id, r) }
  const taken = new Set<string>([...baseIds, ...theirsById.keys()])
  for (const r of ours) { const id = idOf(r); if (typeof id === 'string') taken.add(id) }
  return ours.map(r => {
    const id = idOf(r)
    if (typeof id !== 'string' || baseIds.has(id) || !theirsById.has(id)) return r
    const other = theirsById.get(id)
    if (sameEngramContent(other, r)) return r
    if (file === 'tensions.yaml' && pairOf(r) !== null && pairOf(r) === pairOf(other)) return r
    const to = freshDuplicateId(id, r, taken)
    taken.add(to)
    return { ...(r as object), id: to }
  })
}

/** A review's unordered engram pair (`tensionPairKey` form), or null for a record that is not one. */
function reviewPairOf(r: unknown): string | null {
  const t = r as { engram_a?: unknown; engram_b?: unknown } | null
  return typeof t?.engram_a === 'string' && typeof t?.engram_b === 'string' ? [t.engram_a, t.engram_b].sort().join(':') : null
}

type ReviewLifecycle = { status?: unknown; resolved_by?: unknown; resolved_at?: unknown }
/** How far along `detected → confirmed → dismissed | resolved` a review is. A resolution retired a memory, so it outranks a dismissal. */
const REVIEW_RANK: Record<string, number> = { detected: 0, confirmed: 1, dismissed: 2, resolved: 3 }
const reviewRank = (r: unknown): number => REVIEW_RANK[String((r as ReviewLifecycle | null)?.status ?? 'detected')] ?? 0
const lifecycleOf = (r: unknown) => {
  const x = (r ?? {}) as ReviewLifecycle
  return { status: x.status ?? 'detected', resolved_by: x.resolved_by ?? null, resolved_at: x.resolved_at ?? null }
}

/**
 * Of two records of one review, the one whose lifecycle state stands:
 * N3): the furthest along, so a resolution (with its winner and time) or a
 * dismissal is never reopened by the other device's detected/confirmed copy.
 * Two different resolutions: the earlier one, then the smaller winner id — the
 * same answer whichever device merges.
 */
function standingReview(x: unknown, y: unknown): unknown {
  if (reviewRank(x) !== reviewRank(y)) return reviewRank(x) > reviewRank(y) ? x : y
  const key = (r: unknown) => { const l = lifecycleOf(r); return `${l.resolved_at ?? '\uffff'}\0${l.resolved_by ?? ''}` }
  return key(x) <= key(y) ? x : y
}

/** `record` with the lifecycle fields of `from`. */
const withLifecycle = (record: unknown, from: unknown): unknown => ({ ...(record as object), ...lifecycleOf(from) })

/** Field merge of one review record both devices changed; the lifecycle comes from {@link standingReview}. */
function mergeReview(base: unknown, ours: unknown, theirs: unknown): unknown {
  const merged = mergeValue(base, ours, theirs)
  if (merged === undefined || reviewPairOf(ours) === null || reviewPairOf(ours) !== reviewPairOf(theirs)) return merged
  return withLifecycle(merged, standingReview(ours, theirs))
}

/**
 * One record per unordered memory pair (`recordTensions` keeps one
 * locally). Two devices that detected the same pair under different daily ids
 * hold one review twice. The merged list keeps one: the id already in the base,
 * else the remote's (already published), else the first; its fields are that
 * record's, its lifecycle the standing one of the group.
 */
function onePerReviewPair(list: unknown[], base: unknown[], theirs: unknown[]): unknown[] {
  const idOf = (r: unknown) => (r as { id?: unknown } | null)?.id
  const baseIds = new Set(base.map(idOf))
  const theirIds = new Set(theirs.map(idOf))
  const groups = new Map<string, unknown[]>()
  for (const r of list) {
    const pair = reviewPairOf(r)
    if (pair !== null) groups.set(pair, [...(groups.get(pair) ?? []), r])
  }
  const out: unknown[] = []
  for (const r of list) {
    const pair = reviewPairOf(r)
    const group = pair === null ? undefined : groups.get(pair)
    if (!group || group.length === 1) { out.push(r); continue }
    if (group[0] !== r) continue // emitted at the group's first position
    const keep = group.find(x => baseIds.has(idOf(x))) ?? group.find(x => theirIds.has(idOf(x))) ?? group[0]
    out.push(withLifecycle(keep, group.reduce((a, x) => standingReview(a, x))))
  }
  return out
}

/**
 * Merge the store files of an in-progress `git merge` as records, so
 * both devices' offline saves, corrections and forgets survive. Writes and
 * stages each merged file. Throws when a conflicted file cannot be merged this
 * way (not a store file, or not a shape PLUR writes); the caller aborts the
 * merge, leaving the local store as it was.
 *
 * `split` receives the fresh ids given to the second of two memories one side
 * kept under one id. References stay with the first, which keeps the id.
 *
 * Every side read here is a COMMITTED blob, i.e. already stripped of records
 * this remote never receives; those held records are put back afterwards by
 * the caller's restore step, exactly as after any pull.
 */
function mergeStoreRecords(root: string, split: IdRename[] = []): IdRename[] {
  const unmerged = git(['diff', '--name-only', '--diff-filter=U'], root).split('\n').filter(Boolean)
  const mergeable = new Set<string>(['engrams.yaml', ...SIBLING_STRIP_FILES])
  if (unmerged.some(f => !mergeable.has(f))) throw new Error(UNMERGEABLE)
  const baseRev = gitSafe(['merge-base', 'HEAD', 'MERGE_HEAD'], root)
  if (!baseRev) throw new Error(UNMERGEABLE)

  const load = (rev: string, file: string): { text: string | null; raw: unknown } => {
    const text = committedFile(root, rev, file)
    if (text === null) return { text, raw: undefined }
    try { return { text, raw: yaml.load(text) } } catch { return { text, raw: null } }
  }
  const sides = (file: string) => ({ base: load(baseRev, file), ours: load('HEAD', file), theirs: load('MERGE_HEAD', file) })
  const write = (file: string, content: string) => {
    noteWrite(root, file, content)
    atomicWrite(join(root, file), content)
    git(['add', '-f', '--', file], root)
  }

  // engrams.yaml first: its id renames apply to the sibling records too.
  let renames: IdRename[] = []
  const map = new Map<string, string>()
  {
    const file = 'engrams.yaml'
    const s = sides(file)
    const conflicted = unmerged.includes(file)
    const changedBoth = s.base.text !== s.ours.text && s.base.text !== s.theirs.text
    if (conflicted || changedBoth) {
      const list = (text: string | null): unknown[] | null => {
        if (text === null) return []
        try { return engramStoreEntries(join(root, file), text, Buffer.byteLength(text)) } catch { return null }
      }
      const b = list(s.base.text), o = list(s.ours.text), t = list(s.theirs.text)
      if (!b || !o || !t) {
        if (conflicted) throw new Error(UNMERGEABLE)
      } else {
        const [bu, ou, tu] = [b, o, t].map(withUniqueIds)
        split.push(...ou.renames, ...tu.renames)
        const clash = renameLocalClashes(bu.rows, ou.rows, tu.rows)
        renames = clash.renames
        for (const r of renames) map.set(r.from, r.to)
        const engrams = mergeRecordLists(bu.rows, clash.ours, tu.rows)
        const after = itemsOf(engrams)
        assertNoUnrecordedLoss(root, itemsOf(clash.ours), after, 'the merge')
        assertNoUnrecordedLoss(root, itemsOf(tu.rows), after, 'the merge')
        // Without the engrams themselves: they are merged by id above, and the
        // field merge compares every pair of list entries.
        const top = (v: unknown) => { const { engrams: _list, ...rest } = isPlainObject(v) ? v : {}; return rest }
        const merged = mergeValue(top(s.base.raw), top(s.ours.raw), top(s.theirs.raw)) as Record<string, unknown>
        write(file, yaml.dump({ ...merged, engrams }, YAML_DUMP_OPTS))
      }
    }
  }

  for (const file of SIBLING_STRIP_FILES) {
    const s = sides(file)
    const conflicted = unmerged.includes(file)
    const oursChanged = s.base.text !== s.ours.text
    const changedBoth = oursChanged && s.base.text !== s.theirs.text
    if (!conflicted && !changedBoth && !(oursChanged && map.size > 0)) continue
    const list = (side: { text: string | null; raw: unknown }): unknown[] | null =>
      side.text === null ? [] : Array.isArray(side.raw) ? side.raw : null
    const b = list(s.base), o = list(s.ours), t = list(s.theirs)
    if (!b || !o || !t) {
      if (conflicted) throw new Error(UNMERGEABLE)
      continue
    }
    const oursNow = renameSiblingClashes(file, b, map.size > 0 ? o.map(r => renameIdRefs(r, map)) : o, t)
    const merged = file === 'tensions.yaml'
      ? onePerReviewPair(mergeRecordLists(b, oursNow, t, mergeReview), b, t)
      : mergeRecordLists(b, oursNow, t)
    write(file, yaml.dump(merged, SIBLING_DUMP_OPTS))
  }
  return renames
}

/**
 * A pull that rewrote engrams.yaml is a PLUR write too: record the count that
 * landed for the daily backup's shrink gate. Without it a legitimate pulled
 * shrink of more than 10% (another machine forgot or compacted) would be
 * refused as "shrunk" by the next day's backup, until PLUR's next local write
 * recorded the new count.
 * Only a file that passes the loader's shape rule is counted; anything else is
 * left for the gate to refuse.
 */
function recordPulledCount(storePath: string, before: string | null): void {
  if (!existsSync(storePath)) return
  const after = readFileSync(storePath, 'utf8')
  if (after === before) return
  let count: number
  try {
    count = engramStoreEntries(storePath, after, Buffer.byteLength(after)).length
  } catch {
    return
  }
  recordLastWritten(storePath, count)
}

/** A shared remote would receive commits that hold more than may be shared. Nothing was pushed. */
export class SyncSharedHistoryError extends Error {
  constructor(readonly root: string, commit: string, what: string, remote?: string) {
    // A credential in the address is not repeated.
    const address = remote === undefined ? [] : /:\/\/[^/]*@/.test(remote) ? [{ placeholder: '<remote>' }] : [remote]
    const command = plurCommand(['sync', ...address, '--fresh-history'], { store: root }) ?? 'plur sync <remote> --fresh-history'
    super(
      `[plur] refusing to push to a shared remote: the git history of this store holds content that may not be shared ` +
      `(${what}, in commit ${commit.slice(0, 10)}). Pushing a branch pushes its whole history. Nothing was pushed.\n` +
      `To share from a clean start, run: ${command}\n` +
      `It pushes one new commit with only what may be shared. The old history stays on this machine, on a branch of its own, and your memories are not changed.`,
    )
    this.name = 'SyncSharedHistoryError'
  }
}

/** A git object's content, whatever its size, untrimmed. */
function gitRaw(args: string[], cwd: string): string {
  assertLocksHeld()
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: GIT_COMMAND_TIMEOUT_MS, maxBuffer: 1 << 30 })
}

/** path -> [mode, blob] of every file in a commit. */
function treeOf(root: string, commit: string): Map<string, [string, string]> {
  return new Map(gitRaw(['ls-tree', '-r', '-z', commit], root).split('\0').filter(Boolean).map(line => {
    const tab = line.indexOf('\t')
    const [mode, , blob] = line.slice(0, tab).split(' ')
    return [line.slice(tab + 1), [mode, blob]] as const
  }))
}

function syncablePath(file: string): boolean {
  return (SYNC_PATHS as readonly string[]).includes(file) ||
    (file.startsWith('packs/') && (PACK_ALLOW_NAMES as readonly string[]).includes(basename(file)))
}

/** The remote branch a sync pushes to. */
function pushBranch(root: string): string {
  const upstream = gitSafe(['rev-parse', '--abbrev-ref', '@{u}'], root)
  return upstream?.startsWith('origin/') ? upstream.slice('origin/'.length) : git(['rev-parse', '--abbrev-ref', 'HEAD'], root)
}

/**
 * The commits the push address has now, by ref, of those this repository
 * knows. Asked of the remote itself: the tracking refs can describe another
 * repository (origin was given a new address, or pushes elsewhere). Throws
 * when the remote does not answer.
 */
function remoteTips(root: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const line of gitRaw(['ls-remote', git(['remote', 'get-url', '--push', 'origin'], root)], root).split('\n').filter(Boolean)) {
    const [sha, ref] = line.split('\t')
    if (gitSafe(['cat-file', '-e', `${sha}^{commit}`], root) !== null) out.set(ref, sha)
  }
  return out
}

/**
 * The first commit a push to a shared remote would send that holds something
 * the shared push set does not, or null. Every commit reachable from HEAD that
 * the remote does not have is read, with its whole tree, so content removed
 * since counts too. A record or file the remote branch already carries is not
 * news to it. Anything unreadable counts as not shareable.
 *
 * Sharing is judged as of now, too: a memory committed while public and since
 * made private, forgotten, removed or reworded is `withdrawn`. That is
 * reported only when no commit holds something that was not shareable to
 * begin with.
 */
function unshareableCommit(root: string, tips: ReadonlyMap<string, string>): { commit: string; what: string; withdrawn?: true } | null {
  const commits = gitRaw(['rev-list', 'HEAD', '--not', ...new Set(tips.values())], root).split('\n').filter(Boolean)
  if (commits.length === 0) return null
  const tip = tips.get(`refs/heads/${pushBranch(root)}`)
  const theirs = tip ? treeOf(root, tip) : new Map<string, [string, string]>()
  const common = tip ? gitSafe(['merge-base', 'HEAD', tip], root) : null
  const agreed = common ? treeOf(root, common) : new Map<string, [string, string]>()
  const records = (file: string, blob: string): unknown[] => {
    const text = gitRaw(['cat-file', 'blob', blob], root)
    if (file === 'engrams.yaml') return engramStoreEntries(file, text, Buffer.byteLength(text))
    const list = yaml.load(text)
    if (!Array.isArray(list)) throw new Error(`${file} is not a list`)
    return list
  }
  const theirRecords = new Map<string, Set<string>>()
  const known = (file: string, record: unknown): boolean => {
    let set = theirRecords.get(file)
    if (!set) {
      set = new Set()
      const entry = theirs.get(file)
      // Also as it was when this machine last had the remote's version.
      for (const blob of new Set([entry?.[1], agreed.get(file)?.[1]])) {
        if (blob) try { for (const x of records(file, blob)) set.add(JSON.stringify(x)) } catch { /* unreadable there: nothing is known */ }
      }
      theirRecords.set(file, set)
    }
    return set.has(JSON.stringify(record))
  }
  const keep = pushKeep('shared')
  const extensions = knownExtensionNames(root)
  const textNow = new Map(committedRows(root, readEngramList(root)?.list ?? [], 'shared').map(e => [String(e?.id ?? ''), sharedText(withoutExtensionSlots(e, extensions))]))
  const idsNow = new Set(textNow.keys())
  let withdrawn: { commit: string; what: string; withdrawn: true } | null = null
  const checked = new Set<string>()
  for (const commit of commits) {
    const tree = treeOf(root, commit)
    const store = tree.get('engrams.yaml')?.[1] ?? ''
    let shared: Set<string> | null = null
    for (const [file, [mode, blob]] of tree) {
      const sibling = (SIBLING_STRIP_FILES as readonly string[]).includes(file)
      // A side record is judged by the memories of its own commit.
      const key = `${file}\0${mode}\0${blob}\0${sibling ? store : ''}`
      if (checked.has(key)) continue
      checked.add(key)
      if (theirs.get(file)?.[1] === blob) continue
      if (!syncablePath(file) || (mode !== '100644' && mode !== '100755')) return { commit, what: `the file ${escapedText(file, { max: 80 })}` }
      if (file !== 'engrams.yaml' && !sibling) continue
      try {
        if (file === 'engrams.yaml') {
          const rows = records(file, blob) as EngramRecord[]
          const bad = rows.filter(e => (!keep(e) || withoutExtensionSlots(e, extensions) !== e) && !known(file, e))
          if (bad.length > 0) return { commit, what: `${bad.length} private, personal or forgotten memor${bad.length === 1 ? 'y' : 'ies'}` }
          if (!withdrawn && rows.some(e => textNow.get(String(e?.id ?? '')) !== sharedText(e) && !known(file, e))) {
            withdrawn = { commit, what: 'a memory no longer shared in that form', withdrawn: true }
          }
        } else {
          shared ??= new Set((store ? records('engrams.yaml', store) as EngramRecord[] : []).filter(keep).map(e => String(e?.id ?? '')))
          const keepRecord = siblingKeep(shared)
          const list = records(file, blob)
          const bad = list.filter(x => !keepRecord(x) && !known(file, x))
          if (bad.length > 0) return { commit, what: `${bad.length} record(s) in ${file} about memories that are not shared` }
          const keepNow = siblingKeep(idsNow)
          if (!withdrawn && list.some(x => !keepNow(x) && !known(file, x))) {
            withdrawn = { commit, what: `a record in ${file} about a memory no longer shared`, withdrawn: true }
          }
        }
      } catch {
        return { commit, what: `a version of ${file} that cannot be read` }
      }
    }
  }
  return withdrawn
}

/** What a memory says, without the counters and ratings that move on their own. */
function sharedText(e: EngramRecord): string {
  return JSON.stringify(['statement', 'rationale', 'summary', 'source', 'domain', 'tags', 'contraindications', 'dual_coding', 'knowledge_anchors', 'structured_data'].map(k => e?.[k] ?? null))
}

/**
 * Replace the commits a shared remote does not have with one commit holding
 * the shared push set, built on what the remote and this branch have in
 * common (nothing, on a first connection). The old commits stay on a local
 * branch, whose name is returned. The working files are not touched.
 */
function startFreshHistory(root: string, tips: ReadonlyMap<string, string>): string {
  const old = git(['rev-parse', 'HEAD'], root)
  const ref = git(['symbolic-ref', 'HEAD'], root)
  const tip = tips.get(`refs/heads/${pushBranch(root)}`)
  const base = tip ? gitSafe(['merge-base', old, tip], root) : null
  const inBase = base ? treeOf(root, base) : new Map<string, [string, string]>()
  stageStoreFiles(root)
  stageStripped(root, 'shared')
  for (const file of gitRaw(['ls-files', '-z'], root).split('\0').filter(Boolean)) {
    if (!syncablePath(file) && !inBase.has(file)) git(['rm', '--cached', '--quiet', '--', file], root)
  }
  const tree = git(['write-tree'], root)
  const kept = `plur-history-${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}-${old.slice(0, 7)}`
  // Nothing left to share beyond what both have: no commit of its own.
  const clean = base && git(['rev-parse', `${base}^{tree}`], root) === tree
    ? base
    : gitMessage(['commit-tree', tree, ...(base ? ['-p', base] : [])], `plur sync: what may be shared${base ? removalNote(root, base) : ''}`, root)
  git(['branch', '--no-track', kept, old], root)
  git(['update-ref', '-m', 'plur sync --fresh-history', ref, clean, old], root)
  return kept
}

/**
 * Before a push to a shared remote: nothing that may not be shared is in what
 * it would send. With `fresh`, or when it only holds memories withdrawn since
 * they were committed, a history that fails is set aside for a clean
 * one. Returns the branch the old history was kept on, if any. Throws a plain
 * error when the remote does not answer.
 */
function assertShareableHistory(root: string, fresh: boolean, remote?: string): string | undefined {
  const tips = remoteTips(root)
  const found = unshareableCommit(root, tips)
  if (!found) return undefined
  // Commits whose only fault is a memory withdrawn before they could be pushed
  // (offline, say) are replaced without asking, and the result says so:
  // refusing would stop a team's sync after every offline forget.
  if (!fresh && !found.withdrawn) throw new SyncSharedHistoryError(root, found.commit, found.what, remote)
  const kept = startFreshHistory(root, tips)
  const still = unshareableCommit(root, tips)
  if (still) throw new SyncSharedHistoryError(root, still.commit, still.what, remote)
  return kept
}

/**
 * The push of one checked commit to one branch, so that no push setting
 * (followTags, a push refspec, `matching`) adds what was not checked.
 */
function push(root: string, commit: string, first: boolean): void {
  const branch = first ? git(['rev-parse', '--abbrev-ref', 'HEAD'], root) : pushBranch(root)
  // By hash, and never forced: a remote that moved on refuses it.
  git(['push', '--no-follow-tags', 'origin', `${commit}:refs/heads/${branch}`], root)
  if (!first) return
  git(['config', `branch.${branch}.remote`, 'origin'], root)
  git(['config', `branch.${branch}.merge`, `refs/heads/${branch}`], root)
}

const keptNote = (kept: string | undefined): string => kept ? `. The earlier history stays on this machine, on the branch ${kept}.` : ''

/** Undo what an interrupted sync left, and put its held records back. Returns those that still wait. */
function recover(root: string): WithheldFile[] {
  const saved = undoInterrupted(root)
  const waiting = recoverHeld(root)
  saved?.()
  return waiting
}

export function sync(root: string, remote?: string, options?: { remoteType?: SyncRemoteType; freshHistory?: boolean }): SyncResult {
  if (!hasGitCli()) {
    throw new Error('git is not installed. Install git to enable sync.')
  }
  // What a sync that never finished left is put right, and its held records go
  // back, before anything else reads or commits the store.
  const waiting = isGitRepo(root) ? recover(root) : []
  if (isGitRepo(root)) assertNothingInProgress(root)
  pin(root)
  try {
    return asRunningSync(root, () => runSync(root, remote, options, waiting))
  } finally {
    pinned = null
  }
}

function runSync(root: string, remote: string | undefined, options: { remoteType?: SyncRemoteType; freshHistory?: boolean } | undefined, waiting: WithheldFile[]): SyncResult {
  // Default `personal` mirrors everything; `shared` is an explicit opt-in.
  const remoteType: SyncRemoteType = options?.remoteType ?? 'personal'
  const fresh = options?.freshHistory === true
  if (fresh && remoteType !== 'shared') {
    throw new Error('A fresh history is only for a shared remote (sync.remote_type: shared in config.yaml); a personal remote gets the whole history.')
  }

  // State 1: No git repo — initialize
  if (!isGitRepo(root)) {
    // Before anything is created: a new store is not pushed over an existing one.
    if (remote && remoteBranch(root, remote) !== null) throw new SyncJoinNeededError(root, remote)
    initRepo(root, remoteType)
    if (remote) {
      git(['remote', 'add', 'origin', remote], root)
      push(root, git(['rev-parse', 'HEAD'], root), true)
      return { action: 'initialized', message: `Initialized and pushed to ${remote}`, remote, files_changed: 0, warning: stripWarning(root, remoteType) }
    }
    return {
      action: 'initialized',
      message: 'Initialized local git repo. Call plur.sync with remote to enable cross-device sync.',
      remote: null,
      files_changed: 0,
    }
  }

  let heldPending = waiting

  // Add remote if provided and not yet set
  const existingRemote = getRemote(root)
  const history = remote && !existingRemote ? remoteBranch(root, remote) : null
  if (remote && history !== null) {
    connectRelated(root, remote, history)
    try {
      return sync(root, undefined, options)
    } catch (err) {
      // Refused: the store is as unconnected as it was.
      gitSafe(['remote', 'remove', 'origin'], root)
      throw err
    }
  }
  if (remote && !existingRemote) {
    git(['remote', 'add', 'origin', remote], root)
    const filesChanged = commitChanges(root, remoteType)
    let kept: string | undefined
    if (remoteType === 'shared') {
      // What the remote already has is not news to it.
      gitSafe(['fetch', 'origin', '--quiet'], root)
      try {
        kept = assertShareableHistory(root, fresh, remote)
      } catch (err) {
        // Refused: the store is as unconnected as it was.
        gitSafe(['remote', 'remove', 'origin'], root)
        throw err
      }
    }
    push(root, git(['rev-parse', 'HEAD'], root), true)
    return { action: 'synced', message: `Remote added and pushed to ${remote}${keptNote(kept)}`, remote, files_changed: filesChanged, warning: stripWarning(root, remoteType) }
  }

  // State 2: Git repo, no remote
  if (!existingRemote) {
    const filesChanged = commitChanges(root, remoteType)
    if (filesChanged === 0) {
      return { action: 'up-to-date', message: 'No changes to commit. Add a remote with await plur.sync({ remote: "..." }) to enable cross-device sync.', remote: null, files_changed: 0 }
    }
    return { action: 'committed', message: `Committed ${filesChanged} file(s) locally.`, remote: null, files_changed: filesChanged }
  }

  // State 3: Git repo with remote — full sync
  // Before the commit, so a refused sync leaves the repository as it was.
  assertPushKeepsStore(root)
  const filesChanged = commitChanges(root, remoteType)

  let kept: string | undefined
  let behind = 0
  let behindAfter = 0
  let aheadBefore = 0
  let aheadAfter = 0
  let pullFailed = false
  // NOT via `gitSafe`: it swallows the error and returns null, so a rejected
  // push (expired credentials, no network, non-fast-forward) would look
  // identical to a successful one, and an agent caller would report the sync
  // worked while the engrams sit unpushed.
  let pushError: string | null = null
  // One round: fetch, check that commit, take it over, push. Again when the
  // remote got another commit meanwhile.
  let last: string | undefined
  for (let round = 0; round < 4; round++) {
    gitSafe(['fetch', 'origin', '--quiet'], root)
    pin(root)
    if (round > 0 && upstream(root) === last) break
    last = upstream(root)
    // Before the pull, which would build merge commits on top of it.
    if (remoteType === 'shared') {
      try {
        kept = assertShareableHistory(root, fresh && round === 0) ?? kept
      } catch (err) {
        // A remote that does not answer is reported by the push below.
        if (err instanceof SyncSharedHistoryError) throw err
      }
    }
    const incoming = countDiff(root, 'behind')
    behind += incoming
    if (round === 0) aheadBefore = countDiff(root, 'ahead')
    if (incoming > 0) {
      assertIncomingAllowlisted(root)
      assertIncomingKeepsStore(root)
      const storePath = join(root, 'engrams.yaml')
      const before = existsSync(storePath) ? readFileSync(storePath, 'utf8') : null
      // A process outside the store lock (an older client) may have written
      // since the commit above. Commit that write too, or git refuses the pull.
      commitChanges(root, remoteType)
      let pulledResult = movingFrom(root, () => pullRebase(root, remoteType))
      if (!pulledResult.ok && commitChanges(root, remoteType) > 0) {
        const rewrote = pulledResult.rewroteSiblings
        pulledResult = movingFrom(root, () => pullRebase(root, remoteType))
        pulledResult.rewroteSiblings.push(...rewrote)
      }
      // So that a pull that silently failed is not reported as `synced`.
      pullFailed = !pulledResult.ok
      if (pulledResult.unresolved.length > 0) heldPending = readHeldRecovery(root) ?? pulledResult.unresolved
      recordPulledCount(storePath, before)
      // Committed sibling records rewritten after a rename: commit them now so
      // this sync pushes the correction (it is the user's own remote).
      if (pulledResult.ok && pulledResult.rewroteSiblings.length > 0) commitChanges(root, remoteType)
    }
    behindAfter = incoming > 0 ? countDiff(root, 'behind') : 0
    pushError = null
    const ahead = countDiff(root, 'ahead')
    if (ahead === 0) break
    aheadAfter = ahead
    // Again: a process outside the store lock may have written since.
    assertPushKeepsStore(root)
    try {
      let commit = git(['rev-parse', 'HEAD'], root)
      const aside = remoteType === 'shared' ? assertShareableHistory(root, false) : undefined
      if (aside) { kept = aside; commit = git(['rev-parse', 'HEAD'], root) }
      push(root, commit, false)
      pinned = { root, commit }
      break
    } catch (err) {
      if (err instanceof SyncSharedHistoryError) throw err
      pushError = ((err as Error).message || '').trim() || 'git push failed'
    }
  }
  const pulled = behind - behindAfter

  repackIfLarge(root)

  const heldNote = heldPendingNote(root, heldPending)
  const warn = (): string | undefined => {
    // stripWarning parses engrams.yaml; with held records pending it may be the unreadable file.
    let w: string | undefined
    try { w = stripWarning(root, remoteType) } catch { w = undefined }
    return heldNote ? (w ? `${heldNote} ${w}` : heldNote) : w
  }

  if (filesChanged === 0 && behind === 0 && aheadBefore === 0 && !heldNote) {
    return { action: 'up-to-date', message: 'Already in sync.', remote: existingRemote, files_changed: 0, warning: stripWarning(root, remoteType) }
  }

  const parts: string[] = []
  if (filesChanged > 0) parts.push(`${filesChanged} file(s) committed`)
  // Report what was actually integrated, and say so plainly when it was not:
  // claiming a pull that did not happen makes a user believe two machines
  // agree when they do not.
  if (pulled > 0) parts.push(`pulled ${pulled} remote commit(s)`)
  if (pullFailed || behindAfter > 0) {
    parts.push(`NOT pulled — still ${behindAfter} commit(s) behind the remote; resolve locally and retry`)
  }
  // `aheadAfter` is measured BEFORE the push, so it counts the commits this
  // sync pushed.
  if (aheadAfter > 0 && !pushError) parts.push('pushed')
  // Say it in the message too — a caller reading only the text still sees it.
  if (pushError) parts.push('NOT pushed — the commit is local only')
  if (heldNote) parts.push(`scope:local records NOT restored — see ${relative(root, heldRecoveryPath(root))}`)

  return {
    action: 'synced',
    message: `Synced. ${parts.join(', ')}${keptNote(kept) || '.'}`,
    remote: existingRemote,
    files_changed: filesChanged,
    warning: warn(),
    ...(pushError ? { push_error: pushError } : {}),
  }
}

/** For sync-join.ts only. */
export const _syncInternals = {
  recover, committedFile, mergeValue, isOther, siblingKeep,
  withUniqueIds,
  git, gitSafe, assertNoUnmergedStoreFiles, renameLocalClashes, renameSiblingClashes, renameIdRefs, mergeRecordLists, mergeReview, onePerReviewPair,
  GITIGNORE, YAML_DUMP_OPTS, SIBLING_DUMP_OPTS,
  /** A file sync carries: a root store file, or an allowlisted file inside a pack. */
  syncable: (file: string): boolean => file === 'packs' ? false : (SYNC_PATHS as readonly string[]).includes(file)
    || (file.startsWith('packs/') && !file.split('/').some(seg => seg === '..' || seg === '') && (PACK_ALLOW_NAMES as readonly string[]).includes(basename(file))),
}

/** security audit 2026-11-06: files derived from a store take the store file's mode (undefined when it cannot be stat'ed). */
export function storeFileMode(storeFile: string): number | undefined {
  try { return statSync(storeFile).mode & 0o777 } catch { return undefined }
}
