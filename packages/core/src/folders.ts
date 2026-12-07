import { makeStoreDir } from './store-access.js'
import { existsSync, readFileSync, readdirSync, rmSync, mkdirSync, lstatSync, realpathSync, statSync, writeFileSync } from 'fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { homedir } from 'os'
import { randomBytes } from 'crypto'
import yaml from 'js-yaml'
import { checkFolderMapText, describeFolderMapIssues, editFolderMapText, planFolderMapRepair, type FolderMapIssue } from './folder-map-check.js'
import { logger } from './logger.js'
import { withLock } from './file-lock.js'
import { atomicWrite } from './atomic-write.js'
import { ensurePrivateDir, folderCodeDir, isOwnDir, isPrivateDir } from './private-dir.js'
import { safeSessionKey } from './session-files.js'
import { canonicalize, canonicalSpellings, findProjectConfigPath, readProjectConfigFromPath } from './project-config.js'
import { resolveProjectRemoteFromConfig } from './project-remote.js'
import { isSharedScope } from './scope-util.js'
import { isLocalOnlyScope } from './scope-target.js'
import { renderFolderMapText, surgicalFolderMapText } from './folder-map-text.js'
import { escapedPath, folderCommandOfferable } from './folder-ask.js'
import { plurCommand, scopeArg } from './shell.js'
import { resolveScopeTarget } from './store-resolver.js'
import { loadConfig } from './config.js'
import { resolvePinningConfig, type StoreEntry } from './schemas/config.js'
import { findGitRoot, gitDefaultScope, type GitScopeSource, type GitScopeOutcome, type OriginRead } from './git-origin.js'

/**
 * The folder map: `<PLUR home>/folders.yaml` holds the user's own decisions about
 * folders — on / off / ask / remote-only, a default write `scope`, and `trusted`.
 * It is written only through the CLI; a repo's `.plur.yaml` is only a REQUEST.
 * `remote-only`: memory lives only on the team server in `scope` (served by a url
 * store); unscoped writes go there, personal/local scopes are refused, recall reads
 * that scope plus packs, never the local store (enforced by `Plur.bindFolder`).
 * New files start from renderFolderMapText (folder-map-text.ts); later writes edit
 * only changed entries and keep comments and order (editFolderMapText).
 */

export type FolderMode = 'on' | 'off' | 'ask' | 'remote-only'

export interface FolderEntry {
  path: string
  plur?: FolderMode
  scope?: string
  trusted?: boolean
  /**
   * The path is a literal folder even though it contains `*` or `?` (a folder
   * really named `proj?`): it is never read as a glob.
   */
  literal?: boolean
}

export interface FolderMap {
  version: 1
  folders: FolderEntry[]
}

/** Where a policy decision came from. */
/** Where and why the folder map cannot be used. */
export interface FolderMapFault {
  file: string
  line?: number
  column?: number
  /** Plain words, e.g. "line 4: indentation — `plur:` is indented 5 spaces, expected 4 (…)". */
  problem?: string
  /** True when `plur folders repair` can fix it. */
  fixable?: boolean
  /** When fixable: what the repair changes, in one line without values (shown to the user before `--yes`). */
  repair_summary?: string
}

export type FolderPolicySource = 'map' | 'plur-yaml' | 'mcp-config' | 'default' | 'git'

/**
 * Team servers a folder sends nothing to on its own (`dial: always` does not
 * count for them; a call that names one of their scopes does):
 *  - `servers: 'all'` under an untrusted `.plur.yaml`: the file is what turned
 *    memory on, so no server is dialled because of it;
 *  - the company servers that list their repositories and do not list this
 *    one's git origin. A store that lists no repositories is never in here.
 * `certain` is false when the origin or the list could not be read or is
 * stale: the list may then be refreshed from here, and nothing else.
 */
export interface WithheldServers { servers: 'all' | string[]; certain: boolean }

/** The servers withheld from a window with several folders: those any of them withholds. */
export function mergeWithheld(all: ReadonlyArray<WithheldServers | undefined>): WithheldServers | undefined {
  const some = all.filter((w): w is WithheldServers => w !== undefined)
  if (some.length === 0) return undefined
  const servers = some.some(w => w.servers === 'all') ? 'all' : [...new Set(some.flatMap(w => w.servers))]
  return { servers, certain: some.some(w => w.certain) }
}

export interface FolderPolicy {
  mode: FolderMode
  git?: GitScopeOutcome
  /**
   * Default write scope: a map entry's `scope`, else a TRUSTED `.plur.yaml`'s
   * hint. For `remote-only`, the team scope all of the folder's memory uses.
   */
  scope?: string
  /** True only when a `.plur.yaml` names a remote AND a covering entry is `trusted`. */
  remoteAllowed: boolean
  source: FolderPolicySource
  /**
   * Why the decision is not simply what the map or a marker says:
   *  - `untrusted-plur-yaml` (mode `on`, source `plur-yaml`): the repo's
   *    `.plur.yaml` requests settings that need trust. Decision D1 as revised
   *    by the owner on 2026-11-14 ("load memories but ignore untrusted
   *    settings"): memory loads as if the file requested nothing — no scope,
   *    domain or remote from it — and the hooks offer the one-time trust
   *    question (`requested` says what it asks for).
   *  - `malformed-map` / `resolver-error` (mode `ask`): the decision could not
   *    be read; no memory (fail safe).
   */
  reason?: 'untrusted-plur-yaml' | 'malformed-map' | 'resolver-error'
  /** The team servers that get no request from here unless a call names one of their scopes. */
  withheld?: WithheldServers
  /**
   * For `malformed-map`: the folder map that could not be read, the line and
   * column of the problem when there is one (1-based), the problem in plain
   * words (it quotes at most the key on that line), and whether
   * `plur folders repair` can fix it. The decision fails SAFE: the folder is
   * `ask` — no memory — until the file is fixed, never `on` because a
   * project marker is there.
   */
  mapError?: FolderMapFault
  /** What that `.plur.yaml` requests, for the question. Never the token. */
  requested?: { scope?: string; domain?: string; remote_url?: string }
}

export function folderMapPath(root: string): string {
  return join(root, 'folders.yaml')
}

function legacyTrustPath(root: string): string {
  return join(root, 'trust.yaml')
}

// ---------------------------------------------------------------------------
// Pure matching (no filesystem) — exported for tests, including win32 paths.
// ---------------------------------------------------------------------------

type Platform = NodeJS.Platform

/** Normalise a path for comparison: `/` separators, case-folded on win32, no trailing slash. */
function norm(p: string, platform: Platform): string {
  let s = platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p
  while (s.length > 1 && s.endsWith('/') && !/^[a-z]:\/$/i.test(s)) s = s.slice(0, -1)
  return s
}

function firstGlobIndex(p: string): number {
  const m = /[*?]/.exec(p)
  return m ? m.index : -1
}

function globToRegex(pattern: string): RegExp {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '/' && pattern.startsWith('/**', i) && (i + 3 === pattern.length || pattern[i + 3] === '/')) {
      re += '(?:/.*)?'
      i += 2
    } else if (c === '*' && pattern[i + 1] === '*') {
      re += '.*'
      i += 1
    } else if (c === '*') {
      re += '[^/]*'
    } else if (c === '?') {
      re += '[^/]'
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${re}$`)
}

/**
 * True when `pattern` covers `target`. Both must already be absolute and
 * expanded. A literal directory covers itself and everything below it; a glob
 * covers any path it matches and everything below a match.
 */
export function folderPatternMatches(pattern: string, target: string, platform: Platform = process.platform, literal = false): boolean {
  const p = norm(pattern, platform)
  const t = norm(target, platform)
  if (literal || firstGlobIndex(p) === -1) {
    if (t === p) return true
    return t.startsWith(p.endsWith('/') ? p : p + '/')
  }
  const re = globToRegex(p)
  let cur = t
  for (;;) {
    if (re.test(cur)) return true
    const i = cur.lastIndexOf('/')
    if (i < 0) return false
    let parent = i === 0 ? '/' : cur.slice(0, i)
    if (/^[a-z]:$/i.test(parent)) parent += '/'
    if (parent === cur) return false
    cur = parent
  }
}

/** Specificity: literal prefix length, then segment count. */
export function folderPatternSpecificity(pattern: string, platform: Platform = process.platform, literal = false): [number, number] {
  const p = norm(pattern, platform)
  const g = literal ? -1 : firstGlobIndex(p)
  return [g === -1 ? p.length : g, p.split('/').filter(Boolean).length]
}

/** Expand a leading `~` against `home`. */
export function expandHome(p: string, home: string): string {
  if (p === '~') return home
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(home, p.slice(2))
  return p
}

// ---------------------------------------------------------------------------
// Entry forms — the fail-closed trust semantics, applied to map entries.
// ---------------------------------------------------------------------------

/**
 * The spellings of a stored entry a check accepts; the checked folder is always
 * canonical. Fails CLOSED (this module is the trust rule's single home): a stored
 * entry is made absolute and normalised but NEVER resolved on disk, so a symlink
 * planted after the decision cannot redirect it. `~` expands against both the home
 * as given and its canonical form. `lax` (only for `off`, where matching more is
 * safe) also accepts the entry with its parent, or all of it, canonicalised.
 */
function entryForms(entryPath: string, home: string, lax: boolean, literalPath = false): string[] {
  const homes = entryPath === '~' || entryPath.startsWith('~/') || entryPath.startsWith('~\\')
    ? [...new Set([home, canonicalize(home)])]
    : [home]
  const forms = new Set<string>()
  for (const h of homes) {
    const expanded = expandHome(entryPath, h)
    const g = literalPath ? -1 : firstGlobIndex(expanded)
    let literal: string
    let tail: string
    if (g === -1) {
      literal = resolve(expanded)
      tail = ''
    } else {
      const cut = Math.max(expanded.lastIndexOf('/', g), expanded.lastIndexOf(sep, g))
      if (cut <= 0) { forms.add(expanded); continue }
      literal = resolve(expanded.slice(0, cut))
      tail = expanded.slice(cut)
    }
    forms.add(literal + tail)
    if (lax) {
      const parent = dirname(literal)
      // Both canonical spellings: the case-folded one and the
      // case-preserving one, so folding case never drops an `off` match.
      if (parent !== literal) for (const c of canonicalSpellings(parent)) forms.add(join(c, basename(literal)) + tail)
      for (const c of canonicalSpellings(literal)) forms.add(c + tail)
    }
  }
  return [...forms]
}

function entryCovers(entry: FolderEntry, targets: string[], home: string, lax: boolean): boolean {
  const lit = entry.literal === true
  const forms = entryForms(entry.path, home, lax, lit)
  return forms.some(f => targets.some(t => folderPatternMatches(f, t, process.platform, lit)))
}

/**
 * True when what the entry covers depends on the working folder of whichever
 * process reads it: a relative path, or a pattern whose leading folders are.
 * `**` and the like start with the pattern itself and cover the same anywhere.
 */
export function folderEntryIsRelative(e: Pick<FolderEntry, 'path' | 'literal'>): boolean {
  const p = e.path
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\') || isAbsolute(p)) return false
  return e.literal === true || !/^[*?]/.test(p)
}

/**
 * The entries as they count. A relative one (written by hand, or by an older
 * PLUR) grants nothing: no `on`, no scope, no trust. What it restricts still
 * holds (`off` and remote-only: see couldMean), because dropping it would
 * switch memory on.
 */
function counted(entries: FolderEntry[]): FolderEntry[] {
  if (!entries.some(folderEntryIsRelative)) return entries
  return entries.flatMap(e => {
    if (!folderEntryIsRelative(e)) return [e]
    const { trusted: _t, scope, ...rest } = e
    return e.plur === undefined || e.plur === 'on' ? [] : [{ ...rest, ...(e.plur === 'remote-only' && scope ? { scope } : {}) }]
  })
}

/** True when the entry's path is read as a glob. */
function entryIsGlob(e: FolderEntry): boolean {
  return e.literal !== true && hasGlob(e.path)
}

function mostSpecific(entries: Array<{ e: FolderEntry; i: number }>, home: string): FolderEntry | undefined {
  let best: { e: FolderEntry; i: number; s: number[] } | undefined
  for (const c of entries) {
    const lit = c.e.literal === true
    // The last form: a `~` entry is measured on the real home, as the folder
    // it is compared with is. On a tie a folder beats a pattern, then the
    // later entry wins.
    const [len, depth] = folderPatternSpecificity(entryForms(c.e.path, home, false, lit).at(-1)!, process.platform, lit)
    const s = [len, depth, entryIsGlob(c.e) ? 0 : 1, c.i]
    const d = best ? s.map((v, k) => v - best!.s[k]).find(v => v !== 0) ?? 0 : 1
    if (d > 0) best = { ...c, s }
  }
  return best?.e
}

// ---------------------------------------------------------------------------
// Load / save, and the one-time trust.yaml import.
// ---------------------------------------------------------------------------

const warned = new Set<string>()
function warnOnce(key: string, msg: string): void {
  if (warned.has(key)) return
  warned.add(key)
  logger.warning(msg)
}

/** folders.yaml as it was read: its text, or null when there is no file. */
type MapSource = { text: string; utf8: boolean } | null

interface LoadResult { map: FolderMap; malformed: boolean; error?: Omit<FolderMapFault, 'file'>; source?: MapSource }

/** The problem with a folders.yaml's text, or its map (strict, pinpointed). */
function parseMapText(text: string): { map: FolderMap } | { issues: FolderMapIssue[] } {
  const check = checkFolderMapText(text)
  if (!check.ok) return { issues: check.issues }
  const folders = (check.raw.folders ?? []) as FolderEntry[]
  return { map: { version: 1, folders } }
}

/** A broken map's error: the first problem, located, and whether repair can fix the file. */
/**
 * The last broken map's error, by file and exact text. Every hook prompt and
 * gated MCP call asks for it while the map is broken, and the repair plan
 * behind `fixable` is not free; the text comparison is.
 */
const mapErrorCache = new Map<string, { text: string; error: Omit<FolderMapFault, 'file'> }>()

function mapErrorOf(file: string, text: string, issues: FolderMapIssue[], utf8 = true): Omit<FolderMapFault, 'file'> {
  const hit = mapErrorCache.get(file)
  if (hit && hit.text === text && utf8) return hit.error
  const first = issues[0]
  let fixable = false
  let summary: string | undefined
  if (utf8) try {
    // No diff: only `plur folders repair` shows one.
    const plan = planFolderMapRepair(text, { diff: false })
    if (plan.status === 'fixable') { fixable = true; summary = plan.summary }
  } catch { /* not fixable */ }
  const error = {
    ...(first.line !== undefined ? { line: first.line } : {}),
    ...(first.column !== undefined ? { column: first.column } : {}),
    problem: describeFolderMapIssues(issues),
    fixable,
    ...(summary ? { repair_summary: summary } : {}),
  }
  if (utf8) mapErrorCache.set(file, { text, error })
  return error
}

/** "has a problem at line 4: …" / "has a problem: the file is empty …". */
function problemPhrase(message: string): string {
  return /^line \d+/.test(message) ? `has a problem at ${message}` : `has a problem: ${message}`
}

/**
 * Read folders.yaml: null when absent, else the map or why it cannot be used.
 * Absent means ENOENT on the path itself, nothing else. existsSync() also
 * answers false for a dangling symlink, a symlink loop or a parent that
 * cannot be searched — each of those is a map that cannot be read.
 */
function readMapText(file: string): null | { text: string; utf8: boolean } | { unreadable: string } {
  try {
    lstatSync(file)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    return { unreadable: `cannot be read (${code ?? (err as Error).message})` }
  }
  try {
    const bytes = readFileSync(file)
    const text = bytes.toString('utf8')
    // Bytes that do not round-trip are not UTF-8: reported, never repaired.
    return { text, utf8: Buffer.from(text, 'utf8').equals(bytes) }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    const link = (() => { try { return lstatSync(file).isSymbolicLink() } catch { return false } })()
    return { unreadable: `cannot be read (${code ?? (err as Error).message}${link ? ', it is a symlink whose target cannot be read' : ''})` }
  }
}

/**
 * What a broken map means, for the stderr warning: memory is paused
 * in every folder (the hooks, the plugins and the MCP server all treat the
 * folder as undecided and touch no memory), and the command that fixes it.
 */
function pausedUntilFixed(root: string, fault: { fixable?: boolean; line?: number }): string {
  // Null for a store path with no safe form: the command is then named
  // without it, and the reader supplies their own --path.
  const cmd = plurCommand(['folders', 'repair'], { store: root }) ?? 'plur folders repair (with --path naming your store)'
  const paused = 'PLUR memory is paused in every folder until the map is fixed.'
  if (fault.fixable === true) return `${paused} Run \`${cmd}\` to see the problem and repair it (it asks first).`
  // Repair cannot fix this file: say what to do instead of sending the
  // user to a command that will refuse.
  const where = fault.line !== undefined ? `line ${fault.line}` : 'it'
  return `${paused} \`${cmd}\` cannot fix it automatically: fix ${where} by hand (\`${cmd}\` re-checks the file).`
}

function readMapFile(root: string): LoadResult | null {
  const file = folderMapPath(root)
  const r = readMapText(file)
  if (r === null) return null
  if ('unreadable' in r) {
    warnOnce(`malformed:${file}`, `[plur:folders] ${file} ${r.unreadable} — ${pausedUntilFixed(root, { fixable: false })}`)
    return { map: { version: 1, folders: [] }, malformed: true, error: { problem: r.unreadable, fixable: false } }
  }
  const parsed = parseMapText(r.text)
  if ('map' in parsed) return { map: parsed.map, malformed: false, source: r }
  // The same cases the MCP gate refuses: an empty file and an unknown
  // top-level key count too, so the hooks and plugins agree with it.
  const error = mapErrorOf(file, r.text, parsed.issues, r.utf8)
  warnOnce(`malformed:${file}`, `[plur:folders] ${file} ${problemPhrase(error.problem!)} — ${pausedUntilFixed(root, error)}`)
  return { map: { version: 1, folders: [] }, malformed: true, error }
}

/** What a broken folder map is, where, and whether `plur folders repair` can fix it. */
export interface FolderMapProblem extends FolderMapFault {
  /** The problem as a predicate on the file: "<file> <problem>". */
  problem: string
  fixable: boolean
}

/**
 * Why the folder map cannot be used, or null when it can (or does not exist).
 * Read-only: unlike {@link loadFolderMap} it never imports trust.yaml, so it
 * never writes folders.yaml. For callers that must fail safe on a broken map
 * (the MCP memory tools) instead of reading it as empty.
 *
 * Strict: a map that says nothing is not
 * "no decisions" when the file exists, and an unknown top-level key (a typo
 * such as `folder:`) would otherwise drop every decision silently.
 */
export function folderMapProblem(root: string): FolderMapProblem | null {
  const file = folderMapPath(root)
  const r = readMapText(file)
  if (r === null) return null
  if ('unreadable' in r) return { file, problem: r.unreadable, fixable: false }
  const parsed = parseMapText(r.text)
  if ('map' in parsed) return null
  const error = mapErrorOf(file, r.text, parsed.issues, r.utf8)
  return { file, ...error, problem: problemPhrase(error.problem!), fixable: error.fixable === true }
}

/** Read the legacy `trust.yaml` list. Never writes it. */
export function readLegacyTrustEntries(root: string): string[] {
  const file = legacyTrustPath(root)
  if (!existsSync(file)) return []
  try {
    const raw = yaml.load(readFileSync(file, 'utf8')) as { trusted?: unknown } | null | undefined
    return Array.isArray(raw?.trusted) ? raw!.trusted.filter((t): t is string => typeof t === 'string') : []
  } catch (err) {
    warnOnce(`trust:${file}`, `[plur:trust] cannot parse ${file}: ${(err as Error).message} — treating as no trusted directories`)
    return []
  }
}

/**
 * Serialise every read-modify-write of folders.yaml, trust.yaml and the nonce
 * files, so parallel `plur folders set` calls do not lose writes. One lock file, `folders.yaml.lock`, covers all of them,
 * so a dual-written grant or revocation is never interleaved with another.
 * Reentrant within a process (these functions are synchronous and call each
 * other); across processes it is core's O_EXCL `withLock`.
 */
let lockHeld = false
/** Run `fn` holding the folder-map lock (reentrant). */
export function withFolderMapLock<T>(root: string, fn: () => T): T {
  return locked(root, fn)
}

function locked<T>(root: string, fn: () => T): T {
  if (lockHeld) return fn()
  if (!existsSync(root)) makeStoreDir(root)
  return withLock(folderMapPath(root), () => {
    lockHeld = true
    try { return fn() } finally { lockHeld = false }
  }, { maxRetries: 12, baseDelay: 25 })
}

function load(root: string, readOnly = false): LoadResult {
  const existing = readMapFile(root)
  if (existing) return existing
  // First read: import trust.yaml once, entries kept exactly as written.
  // trust.yaml itself is kept in step by the dual-write, not by the import.
  // A read-only caller uses the
  // imported entries in memory and writes nothing.
  const legacy = readLegacyTrustEntries(root)
  const map: FolderMap = { version: 1, folders: legacy.map(path => ({ path, trusted: true })) }
  if (legacy.length > 0 && !readOnly) {
    try {
      // Under the lock, and only if nobody created folders.yaml meanwhile:
      // an import must never overwrite a concurrent writer's map.
      return locked(root, () => {
        const now = readMapFile(root)
        if (now) return now
        saveFolderMap(root, map)
        return readMapFile(root) ?? { map, malformed: false, source: null }
      })
    } catch (err) {
      warnOnce(`import:${root}`, `[plur:folders] could not write ${folderMapPath(root)} while importing trust.yaml: ${(err as Error).message} — using the imported entries in memory`)
    }
  }
  return { map, malformed: false, source: null }
}

/**
 * Load the folder map. A missing file is empty (after importing any
 * trust.yaml entries; with `readOnly`, they are read into memory and nothing
 * is written); a malformed one is empty with one warning. Never throws.
 */
export function loadFolderMap(root: string, readOnly = false): FolderMap {
  return load(root, readOnly).map
}

/**
 * Which entries a write changed, by their index in the map as it was
 * read: the new entry, or null for a removed one; and the entries added at the
 * end. `count` is how many entries the map had.
 */
export interface FolderMapEdit {
  count: number
  replace: Map<number, FolderEntry | null>
  append: FolderEntry[]
}

/** Keys sorted at every level, so two maps compare by content, not key order. */
function sortedJson(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : x))
}

/**
 * The text as read with only `edit`'s entries rewritten, or null when
 * that cannot be done safely: no file, a file that is not valid UTF-8 or not
 * a map this edit matches, or a result that does not read back as exactly
 * `map`. Then the whole map is written.
 */
function editedMapText(r: MapSource, map: FolderMap, edit: FolderMapEdit): string | null {
  if (r === null || !r.utf8) return null
  const replace = new Map<number, Record<string, unknown> | null>()
  for (const [i, e] of edit.replace) replace.set(i, e ? { ...cleanEntry(e) } : null)
  const text = editFolderMapText(r.text, { count: edit.count, replace, append: edit.append.map(e => ({ ...cleanEntry(e) })) })
  if (text === null) return null
  const back = parseMapText(text)
  if (!('map' in back)) return null
  if (sortedJson(back.map.folders.map(cleanEntry)) !== sortedJson(map.folders.map(cleanEntry))) return null
  return text
}

/** A new file: the commented template holding `map`, or null when it does not read back (strictly) as exactly `map`. */
function templateMapText(map: FolderMap): string | null {
  const text = renderFolderMapText(null, map.folders.map(cleanEntry) as unknown as Record<string, unknown>[])
  const back = parseMapText(text)
  if (!('map' in back)) return null
  return sortedJson(back.map.folders.map(cleanEntry)) === sortedJson(map.folders.map(cleanEntry)) ? text : null
}

/**
 * The text as read with only the changed bytes rewritten: a changed
 * value is replaced in place, so a comment after it stays, and the template's
 * `folders: []` takes its first entry. Null when that cannot be done safely —
 * no file, not valid UTF-8, or a result that does not read back (strictly, as
 * the loader reads) as exactly `map`. Then {@link editedMapText} is tried.
 */
function surgicalMapText(r: MapSource, map: FolderMap): string | null {
  if (r === null || !r.utf8) return null
  const bom = r.text.startsWith('\uFEFF')
  const text = surgicalFolderMapText(bom ? r.text.slice(1) : r.text, map.folders.map(cleanEntry) as unknown as Record<string, unknown>[])
  if (text === null) return null
  const out = bom ? `\uFEFF${text}` : text
  const back = parseMapText(out)
  if (!('map' in back)) return null
  if (sortedJson(back.map.folders.map(cleanEntry)) !== sortedJson(map.folders.map(cleanEntry))) return null
  return out
}

/**
 * Write the folder map. Throws on I/O errors — only CLI writes call this.
 * With `edit` (the entries this write changed), the file's other lines —
 * comments, blank lines, untouched entries — are kept as written;
 * without it, or when that is not safe, the whole map is written.
 * `source` is the file as `map` was read from it: the new text is made from
 * that, and a file edited by hand since is not overwritten
 * ({@link FolderMapChanged}). Without it the file is read here.
 */
export function saveFolderMap(root: string, map: FolderMap, edit?: FolderMapEdit, source?: MapSource): void {
  const file = folderMapPath(root)
  const now = readMapText(file)
  const current = now !== null && 'unreadable' in now ? null : now
  if (source === undefined) source = current
  else if (source?.text !== current?.text) throw new FolderMapChanged()
  // A new file starts from the commented template: an example of every
  // setting, one explanation line each.
  const body = !existsSync(file)
    ? templateMapText(map) ?? yaml.dump({ version: 1, folders: map.folders.map(cleanEntry) }, { lineWidth: 120, noRefs: true })
    : surgicalMapText(source, map)
      ?? (edit ? editedMapText(source, map, edit) : null)
      ?? yaml.dump({ version: 1, folders: map.folders.map(cleanEntry) }, { lineWidth: 120, noRefs: true })
  atomicWrite(file, body, { mode: 0o600 })
}

/** folders.yaml was edited by hand between the read and the write of a change. */
class FolderMapChanged extends Error {
  constructor() { super('folders.yaml is being edited by something else; nothing was changed. Run the command again.') }
}

/**
 * Run one change of the map under the lock. The lock keeps PLUR's own writers
 * out, not an editor: when the file changed under the change, it starts over
 * from the new text.
 */
function changeMap<T>(root: string, change: () => T): T {
  return locked(root, () => {
    for (let attempt = 1; ; attempt++) {
      try { return change() } catch (err) {
        if (!(err instanceof FolderMapChanged) || attempt === 3) throw err
      }
    }
  })
}

/** What {@link repairFolderMap} found or did. */
export interface FolderMapRepairResult {
  /**
   * `absent`: no folders.yaml. `ok`: nothing to repair. `fixable`: a repair
   * is possible (dry run). `repaired`: written. `unfixable`: needs a hand fix,
   * nothing changed. `unreadable`: the file cannot be read (a dangling symlink,
   * a permission), nothing changed. `changed`: the file changed since the
   * caller's dry run, nothing written.
   */
  status: 'absent' | 'ok' | 'fixable' | 'repaired' | 'unfixable' | 'unreadable' | 'changed'
  file: string
  /** The text the plan was made from (pass it back as `expect`). */
  before?: string
  diff?: string
  /** What the repair changes, in one line without values. */
  summary?: string
  fixes?: FolderMapIssue[]
  issues?: FolderMapIssue[]
  /** For `unreadable`: why. */
  problem?: string
  backup?: string
  /** After a write: the map re-checked from disk (null = it is fine now). */
  problemAfter?: FolderMapProblem | null
}

/** `20261002T090807Z`: the UTC time, for a backup's name. */
function utcStamp(d: Date): string {
  return d.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '')
}

/**
 * `plur folders repair`: plan the repair of a broken folders.yaml and, with `apply`,
 * perform it under the folder-map lock — backup `folders.yaml.plur-backup-<UTC>`,
 * atomic write (through a symlink to its target), then re-check from disk.
 * Only unambiguous fixes; if any problem needs a hand fix nothing is written. If
 * `expect` (the dry run's `before`) no longer matches the file, nothing is written.
 */
export function repairFolderMap(root: string, opts: { apply: boolean; expect?: string; now?: Date }): FolderMapRepairResult {
  const file = folderMapPath(root)
  const plan = (): FolderMapRepairResult & { bytes?: Buffer; target?: string } => {
    const r = readMapText(file)
    if (r === null) return { status: 'absent', file }
    if ('unreadable' in r) return { status: 'unreadable', file, problem: r.unreadable }
    // Resolve a symlinked map once, and read, back up and write that same
    // file: the link stays a link.
    let target = file
    try { if (lstatSync(file).isSymbolicLink()) target = realpathSync(file) } catch { /* the path itself */ }
    let bytes: Buffer
    try { bytes = readFileSync(target) } catch (err) {
      return { status: 'unreadable', file, problem: `cannot be read (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})` }
    }
    const text = bytes.toString('utf8')
    // Text that does not round-trip is not UTF-8: a repair would replace the
    // bytes it cannot decode. Pinpoint, change nothing.
    if (!Buffer.from(text, 'utf8').equals(bytes)) {
      const n = text.slice(0, text.indexOf('\uFFFD')).split('\n').length
      return { status: 'unfixable', file, before: text, issues: [{ line: n, column: 1, fixable: false,
        message: `line ${n}: the file is not valid UTF-8 text; plur folders repair does not change it — fix that line by hand` }] }
    }
    const p = planFolderMapRepair(text)
    if (p.status === 'ok') return { status: 'ok', file, before: text }
    if (p.status === 'unfixable') return { status: 'unfixable', file, before: text, issues: p.issues }
    return { status: 'fixable', file, before: text, diff: p.diff, fixes: p.fixes, summary: p.summary, bytes, target }
  }
  const strip = ({ bytes: _b, target: _t, ...rest }: ReturnType<typeof plan>): FolderMapRepairResult => rest
  if (!opts.apply) return strip(plan())
  return locked(root, () => {
    const shown = plan()
    if (shown.status !== 'fixable') return strip(shown)
    if (opts.expect !== undefined && opts.expect !== shown.before) return { ...strip(shown), status: 'changed' }
    const p = planFolderMapRepair(shown.before!, { diff: false })
    if (p.status !== 'fixable') return strip(shown)
    // The original bytes, private like the map; never overwrite an earlier
    // backup (two repairs in one second get -2, -3, …).
    const stem = `${file}.plur-backup-${utcStamp(opts.now ?? new Date())}`
    let backup = stem
    for (let n = 2; ; n++) {
      try {
        writeFileSync(backup, shown.bytes!, { mode: 0o600, flag: 'wx' })
        break
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || n > 99) throw err
        backup = `${stem}-${n}`
      }
    }
    atomicWrite(shown.target!, p.after, { mode: 0o600 })
    return { ...strip(shown), status: 'repaired', backup, problemAfter: folderMapProblem(root) }
  })
}

function cleanEntry(e: FolderEntry): FolderEntry {
  const out: FolderEntry = { ...e }
  for (const k of ['plur', 'scope', 'trusted', 'literal'] as const) if (out[k] === undefined) delete out[k]
  return out
}

// ---------------------------------------------------------------------------
// Project markers (mirror of the CLI's isPlurConfigured walk).
// ---------------------------------------------------------------------------

function configHasPlur(path: string): boolean {
  if (!existsSync(path)) return false
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const servers = (parsed as { mcpServers?: Record<string, unknown> } | null)?.mcpServers
    return !!servers && typeof servers === 'object' && Object.prototype.hasOwnProperty.call(servers, 'plur')
  } catch {
    return false
  }
}

/** The project marker in `dir` itself (no walk), or `null`. */
function markerIn(dir: string): 'mcp-config' | 'plur-yaml' | null {
  if (configHasPlur(join(dir, '.mcp.json'))) return 'mcp-config'
  if (configHasPlur(join(dir, '.claude', 'settings.json'))) return 'mcp-config'
  if (configHasPlur(join(dir, '.claude', 'settings.local.json'))) return 'mcp-config'
  if (configHasPlur(join(dir, '.cursor', 'mcp.json'))) return 'mcp-config'
  if (existsSync(join(dir, '.plur.yaml'))) return 'plur-yaml'
  return null
}

/**
 * The first project marker walking up from `cwd` — the same walk, order and
 * home rule as `isPlurConfigured` in packages/cli/src/lib/plur-configured.ts
 * (kept there without a core import so the lightweight hooks stay cheap; a
 * parity test holds the two together). `null` when there is none.
 *
 * The walk stops at the repository root, the same boundary as the
 * `.plur.yaml` lookup (`findProjectConfigPath`): the folder holding `.git` is
 * still checked, nothing above it is. A marker in a folder above a cloned
 * repository does not decide for that repository.
 */
export function findPlurMarker(cwd: string, home: string = homedir()): 'mcp-config' | 'plur-yaml' | null {
  const start = canonicalize(cwd)
  const homeResolved = canonicalize(home)
  let dir = start
  for (;;) {
    const atHome = dir === homeResolved
    if (!atHome || start === homeResolved) {
      const found = markerIn(dir)
      if (found) return found
    }
    if (atHome) return null
    if (existsSync(join(dir, '.git'))) return null
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/**
 * True when two folder paths name the same folder, compared the way the
 * folder matcher compares them on `platform` (case-folded and with `\\` read
 * as `/` on Windows, exact elsewhere; a trailing separator ignored). Exact:
 * unlike `folderPatternMatches`, a parent does not match its children.
 */
export function sameFolderPath(a: string, b: string, platform: Platform = process.platform): boolean {
  return norm(a, platform) === norm(b, platform)
}

/**
 * True when the USER decided on `dir` itself: the folder is on, and a non-pattern folder-map entry names
 * exactly this folder — written by `plur folders set <folder> --on`, a yes to
 * the folder question, or `plur trust`. Nothing a repository ships counts: a
 * project marker in the folder (an MCP config naming plur, a `.plur.yaml`)
 * can switch memory on there, but is not the user's decision about the
 * repository's own store. A folder that is on only through a parent (a
 * parent's entry or pattern, or a marker) has no decision of its own either.
 * Store auto-discovery registers a folder's `.plur/engrams.yaml` only when
 * this is true.
 */
export function hasOwnFolderDecision(dir: string, opts: FolderPolicyOptions): boolean {
  if (resolveFolderPolicy(dir, opts).mode !== 'on') return false
  return hasExactOnEntry(dir, opts.root, opts.home ?? homedir(), opts.readOnly === true)
}

/** A non-pattern folder-map entry that names exactly `dir` and turns it on (or trusts / scopes it). */
function hasExactOnEntry(dir: string, root: string, home: string, readOnly: boolean): boolean {
  const targets = [...new Set([canonicalize(dir), ...canonicalSpellings(dir)])]
  return counted(load(root, readOnly).map.folders).some(e =>
    (e.plur === 'on' || (e.plur === undefined && (e.scope !== undefined || e.trusted === true))) &&
    !entryIsGlob(e) &&
    entryForms(e.path, home, false, e.literal === true).some(f => targets.some(t => sameFolderPath(f, t))))
}

// ---------------------------------------------------------------------------
// Resolution.
// ---------------------------------------------------------------------------

export interface FolderPolicyOptions {
  /** PLUR home (`Plur.paths.root`). */
  root: string
  /** Defaults to `os.homedir()`. */
  home?: string
  /**
   * Write nothing: a legacy `trust.yaml` is read into memory but not imported
   * into `folders.yaml`. For callers that only look.
   */
  readOnly?: boolean
  gitScopes?: readonly GitScopeSource[]
  readOrigin?: (dir: string) => OriginRead
}

/** True when a `trusted: true` entry covers `dir` (canonical target, fail-closed entry forms). */
export function isTrustedInMap(entries: FolderEntry[], dir: string, home: string = homedir()): boolean {
  const target = [canonicalize(dir)]
  return counted(entries).some(e => e.trusted === true && entryCovers(e, target, home, false))
}

function findOffEntries(entries: FolderEntry[], dir: string, home: string): FolderEntry[] {
  const lax = [...new Set([canonicalize(dir), ...canonicalSpellings(dir), resolve(dir)])]
  return entries.filter(e => e.plur === 'off' || (e.plur === 'remote-only' && folderEntryIsRelative(e)) ?
    entryCovers(e, lax, home, true) || couldMean(e, lax) : false)
}

/**
 * Could the relative entry have been meant for one of `targets`? Which folder
 * it was written from is not recorded, so it counts wherever the folder's
 * path ends that way (`proj/**` in every `proj`), in any letter case: an `off`
 * that no longer resolves must not leave memory on. A relative remote-only
 * counts as off there, because its folder may not use personal memory.
 */
function couldMean(e: FolderEntry, targets: string[]): boolean {
  if (!folderEntryIsRelative(e)) return false
  const path = e.path.split(process.platform === 'win32' ? /[\\/]/ : '/').filter(part => part !== '' && part !== '.' && part !== '..').join('/')
  return targets.some(t => folderPatternMatches(`**/${path || '**'}`.toLowerCase(), t.toLowerCase()))
}

/**
 * Every map entry that turns PLUR off in `dir` (resolution step 1). A more
 * specific `on` entry never overrides an `off`, so turning the folder back on
 * means changing ALL of these, which may be parent folders or globs: callers
 * name them in their "how to turn it back on" text.
 */
export function folderOffEntries(dir: string, opts: FolderPolicyOptions): FolderEntry[] {
  return findOffEntries(loadFolderMap(opts.root, opts.readOnly === true).folders, dir, opts.home ?? homedir())
}

/**
 * Decide what PLUR does in `dir`, first match wins:
 *  1. any matching `off` entry → off; an unreadable folders.yaml → ask ('malformed-map');
 *  2. most specific explicit-mode entry is `remote-only` → remote-only (markers and
 *     trusted/scope-only entries never override it);
 *     Then the user's closest entry is `ask` → ask, whatever the repository ships;
 *  3. a `.plur.yaml`: trusted or requesting nothing → on (map `scope` beats its hint,
 *     its remote only when trusted); untrusted with requests → hints ignored, map
 *     decision applies, else on WITHOUT any of its settings, with
 *     `reason: 'untrusted-plur-yaml'` and `requested` so the hooks can offer the
 *     trust question (revised by the owner 2026-11-14: "load
 *     memories but ignore untrusted settings"; it used to be `ask`, no memory);
 *  4. a project MCP config → on;  5. the most specific map entry;  6. else ask (incl. `$HOME`).
 */
export function resolveFolderPolicy(dir: string, opts: FolderPolicyOptions): FolderPolicy {
  return withRepositoryScope(dir, opts, resolveMappedFolderPolicy(dir, opts))
}

/**
 * With PLUR_FOLDER_SCOPE=project, a folder that is on and has no scope of its
 * own gets one named after its repository. Without a scope, injection applies
 * no filter, so one project's notes reach every other. Only adds a missing
 * scope: never turns a folder on and never replaces a scope already chosen.
 */
function withRepositoryScope(dir: string, opts: FolderPolicyOptions, policy: FolderPolicy): FolderPolicy {
  if (process.env.PLUR_FOLDER_SCOPE !== 'project' || policy.mode !== 'on' || policy.scope || policy.reason) return policy
  const home = opts.home ?? homedir()
  const base = findGitRoot(dir) ?? plainFolderBase(dir, opts.root, home)
  if (coversHomeOrRoot(base, home)) return policy
  const name = basename(base).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!name) return policy
  const scope = `project:${name}`
  // A folder's name never chooses where its writes go: a scope a url store
  // claims would make this folder's memory a push target (review of #1870,
  // with #1860). The folder then keeps no scope, as without the variable.
  if (!isLocalOnlyScope(scope, configuredStores(opts.root))) return policy
  return { ...policy, scope }
}

/**
 * The folder a scope is named after outside a git repository: the nearest
 * `.plur.yaml`'s folder, else the folder the most specific covering map entry
 * turned on (for a glob entry, the folder it matched), else `dir` itself. So
 * `notes/src` and `notes/docs` share `notes`'s scope instead of each having
 * its own.
 */
function plainFolderBase(dir: string, root: string, home: string): string {
  const configPath = findProjectConfigPath(dir)
  if (configPath) return dirname(configPath)
  const target = canonicalize(dir)
  const covering = counted(load(root, true).map.folders).map((e, i) => ({ e, i }))
    .filter(c => c.e.plur === 'on' && entryCovers(c.e, [target], home, false))
  const best = mostSpecific(covering, home)
  if (!best) return dir
  // The highest folder the entry still covers, below home: walking up uses
  // the same matching that chose the entry, so a `~` entry under a symlinked
  // home and a `**` in the middle of a pattern land on the folder they name.
  let base = target
  for (;;) {
    const parent = dirname(base)
    if (parent === base || coversHomeOrRoot(parent, home) || !entryCovers(best, [parent], home, false)) break
    base = parent
  }
  return base
}

function configuredStores(root: string): readonly StoreEntry[] {
  try {
    return loadConfig(join(root, 'config.yaml')).stores ?? []
  } catch {
    return []
  }
}

function resolveMappedFolderPolicy(dir: string, opts: FolderPolicyOptions): FolderPolicy {
  return withWithheldServers(dir, opts, withGitDefault(dir, opts, resolveExplicitFolderPolicy(dir, opts)))
}

/**
 * Says which team servers get nothing from `dir` on its own (WithheldServers).
 * A repository counts as listed by a server only when that server maps its
 * origin to a scope, and the repository is trusted or already uses that
 * scope: the origin is a line in the repository's own .git/config.
 */
function withWithheldServers(dir: string, opts: FolderPolicyOptions, policy: FolderPolicy): FolderPolicy {
  if (policy.reason === 'untrusted-plur-yaml') return { ...policy, withheld: { servers: 'all', certain: true } }
  if (policy.mode !== 'on' || !opts.gitScopes?.length) return policy
  const home = opts.home ?? homedir()
  const gitRoot = findGitRoot(canonicalize(dir))
  if (gitRoot === null || coversHomeOrRoot(gitRoot, home)) return policy
  const git = gitDefaultScope(dir, opts.gitScopes, { read: opts.readOrigin })
  if (git.kind === 'not-git') return policy
  const listed = git.kind === 'scope' &&
    (policy.scope === git.scope || isTrustedInMap(load(opts.root, true).map.folders, gitRoot, home)) ? git.server : null
  const servers = [...new Set(opts.gitScopes.map(s => s.server))].filter(s => s !== listed)
  return servers.length ? { ...policy, withheld: { servers, certain: git.kind !== 'unknown' } } : policy
}

function withGitDefault(dir: string, opts: FolderPolicyOptions, policy: FolderPolicy): FolderPolicy {
  // Only fill an absent default. Never bypass a refusal, a user's explicit
  // ask, or a remote-only choice; legacy trusted settings keep precedence.
  if (!opts.gitScopes?.length || policy.scope || policy.reason ||
    !(policy.mode === 'on' || (policy.mode === 'ask' && policy.source === 'default'))) return policy
  // Rule 5 keeps the home directory (and a root or an ancestor of home) on
  // ask: a dotfiles checkout in $HOME must not switch memory on for
  // everything under it, nor make its origin's project the default there.
  // The origin lookup walks up to the nearest `.git`, so a folder under home
  // with no repository of its own would inherit the home repository's origin:
  // check the enclosing repository's root as well as the folder. On the real
  // path, as the git reader goes: a link from outside home into it is in home.
  const home = opts.home ?? homedir()
  if (coversHomeOrRoot(dir, home)) return policy
  const gitRoot = findGitRoot(canonicalize(dir))
  if (gitRoot !== null && coversHomeOrRoot(gitRoot, home)) return policy
  const git = gitDefaultScope(dir, opts.gitScopes, { read: opts.readOrigin })
  if (git.kind === 'not-git') return policy
  // The origin is read from the folder's own .git/config: repository content,
  // exactly like a .plur.yaml scope hint. A folder can arrive with a .git its
  // author wrote (an archive, a shared or copied folder), so the team scope it
  // names becomes the push destination for unscoped memories only when a
  // trusted map entry covers the repository (security audit 2026-11-06).
  // Otherwise an undecided folder stays an ask that names the scope (the
  // user's yes writes it to the map), and a folder already on stays local.
  if (git.kind === 'scope' && !isTrustedInMap(load(opts.root, true).map.folders, gitRoot ?? dir, home)) {
    if (policy.mode === 'ask') return { ...policy, requested: { scope: git.scope } }
    return { ...policy, mode: 'on', source: 'git', git: { kind: 'local', reason: 'untrusted-origin' } }
  }
  return { ...policy, mode: 'on', source: 'git', git, ...(git.kind === 'scope' ? { scope: git.scope } : {}) }
}

function resolveExplicitFolderPolicy(dir: string, opts: FolderPolicyOptions): FolderPolicy {
  const home = opts.home ?? homedir()
  const loaded = load(opts.root, opts.readOnly === true)
  if (loaded.malformed) {
    // Fail SAFE: an unreadable map could hold an `off`
    // for this folder, so nothing — not even a project marker — turns memory
    // on until it is fixed. `plur folders set` refuses to write it too.
    return {
      mode: 'ask', remoteAllowed: false, source: 'default', reason: 'malformed-map',
      mapError: { file: folderMapPath(opts.root), ...(loaded.error ?? {}) },
    }
  }
  const entries = counted(loaded.map.folders)
  const strict = [canonicalize(dir)]
  // The spellings `off` matches (findOffEntries); remote-only uses them too.
  const lax = [...new Set([strict[0], ...canonicalSpellings(dir), resolve(dir)])]

  if (findOffEntries(entries, dir, home).length > 0) {
    return { mode: 'off', remoteAllowed: false, source: 'map' }
  }

  const matching = entries.map((e, i) => ({ e, i })).filter(c => entryCovers(c.e, strict, home, false))
  const mapScope = mostSpecific(matching.filter(c => c.e.scope), home)?.scope

  const configPath = findProjectConfigPath(dir)
  const marker = configPath ? 'plur-yaml' : findPlurMarker(dir, home)
  const deciding = matching.filter(c => c.e.plur !== undefined || c.e.scope !== undefined || c.e.trusted === true)
  const config = readProjectConfigFromPath(configPath)
  const requests = !!(config.scope || config.domain || config.remote_url)
  const untrustedRequest = configPath !== null && requests &&
    !isTrustedInMap(entries, dirname(configPath), home)
  // remote-only is the user's decision that this
  // folder's memory stays on the team server, so a repo marker (`.plur.yaml`,
  // a project MCP config) must not turn it back into local memory. `off`
  // (above) still wins, and so does a MORE specific entry of the user's own.
  //
  // Only an explicit MODE (on/off/ask/remote-only) decides here: an entry
  // that only sets `trusted` or a `scope` is not a decision about memory.
  // A remote-only entry matches the same spellings
  // `off` does: a confidentiality mode fails closed, like `off`.
  const modeEntries = entries.map((e, i) => ({ e, i })).filter(c => c.e.plur !== undefined &&
    (c.e.plur === 'remote-only' ? entryCovers(c.e, lax, home, true) : entryCovers(c.e, strict, home, false)))
  const bestMode = mostSpecific(modeEntries, home)
  if (bestMode?.plur === 'remote-only') {
    const scope = bestMode.scope ?? mapScope
    return { mode: 'remote-only', ...(scope ? { scope } : {}), remoteAllowed: false, source: 'map' }
  }
  // An `ask` of the user's own (the closest entry with a mode) is a decision
  // too: no marker a repository ships turns memory on there, and neither does
  // an entry below it that only sets a scope or only trusts. An entry that
  // also says `trusted` is past that: the user answered "yes, and trust", or
  // ran `plur trust`, in a folder they had set to ask.
  const best = mostSpecific(deciding, home)
  if (bestMode?.plur === 'ask' && bestMode.trusted !== true) return { mode: 'ask', remoteAllowed: false, source: 'map' }
  if (untrustedRequest && deciding.length === 0) {
    // Decision D1, revised (owner, 2026-11-14: "load memories but ignore
    // untrusted settings"). Memory loads exactly as for a `.plur.yaml` that
    // requests nothing: no scope from it (and, because `reason` is set, no
    // git-origin default either), never its remote. `reason` and `requested`
    // stay so every hook can offer the trust question once per session; trust
    // remains the only way the file's scope, domain or remote apply. Every
    // stricter decision was taken above (off, remote-only, a malformed map) or
    // is a `deciding` entry (an `ask` the user set), so none of them reach here.
    return {
      mode: 'on', remoteAllowed: false, source: 'plur-yaml', reason: 'untrusted-plur-yaml',
      requested: {
        ...(config.scope ? { scope: config.scope } : {}),
        ...(config.domain ? { domain: config.domain } : {}),
        ...(config.remote_url ? { remote_url: config.remote_url } : {}),
      },
    }
  }
  if (marker && !untrustedRequest) {
    // The pin policy and the registered servers come from config.yaml, so a
    // trusted repository's server counts as allowed here exactly when the
    // hooks would dial it (0.24 review round 10, part of #1947).
    let plurConfig: ReturnType<typeof loadConfig> | undefined
    try { plurConfig = loadConfig(join(opts.root, 'config.yaml')) } catch { plurConfig = undefined }
    const remote = resolveProjectRemoteFromConfig({
      isDirectoryTrusted: d => isTrustedInMap(entries, d, home),
      pinPolicyFor: () => (plurConfig ? resolvePinningConfig(plurConfig).agents : 'request'),
      config: plurConfig,
    }, config, configPath)
    const scope = mapScope ?? config.scope
    return {
      mode: 'on',
      ...(scope ? { scope } : {}),
      remoteAllowed: remote.remoteProject !== null,
      source: marker,
    }
  }

  if (best) {
    const mode = best.plur ?? 'on'
    return { mode, ...(mode === 'on' && mapScope ? { scope: mapScope } : {}), remoteAllowed: false, source: 'map' }
  }
  return { mode: 'ask', remoteAllowed: false, source: 'default' }
}

// ---------------------------------------------------------------------------
// Writes (CLI only): set / remove, with the nonce and shared-scope guards.
// ---------------------------------------------------------------------------

export type FolderMapErrorCode = 'malformed' | 'nonce-required' | 'nonce-unknown' | 'nonce-expired' | 'nonce-folder' | 'nonce-answer' | 'nonce-session' | 'nonce-stale' | 'nonce-store' | 'scope-unconfigured' | 'invalid' | 'covers-home'

export class FolderMapError extends Error {
  constructor(public readonly code: FolderMapErrorCode, message: string) {
    super(message)
    this.name = 'FolderMapError'
  }
}

export interface FolderChange {
  mode?: FolderMode
  scope?: string
  /** true sets `trusted`, false clears it. */
  trusted?: boolean
}

/**
 * The one answer a nonce authorises: a `set` (the same shape as the
 * FolderChange it will be compared with) or the removal of the entry.
 * `plur trust` is the answer `{ trusted: true }`. `folders set --no-trusted`
 * is `{ trusted: false }`; `plur untrust` needs no nonce.
 * `{ notNow: true }` is the MCP question's "not now": its nonce
 * authorises no write at all; `plur folders set --not-now` only consumes it,
 * which tells the MCP session that asked to stop asking.
 */
export type FolderAnswer = FolderChange | { remove: true } | { notNow: true }

/**
 * The comparable form of an answer. `--scope X` means on, so it equals
 * `--scope X --on`; everything else must match exactly, `trusted` included
 * (absent, true and false are three different answers).
 */
function answerKey(a: FolderAnswer | undefined | null): string | null {
  if (!a || typeof a !== 'object') return null
  if ('remove' in a) return a.remove === true ? 'remove' : null
  if ('notNow' in a) return a.notNow === true ? 'not-now' : null
  const mode = a.mode ?? (a.scope !== undefined ? 'on' : null)
  return JSON.stringify(['set', mode, a.scope ?? null, a.trusted ?? null])
}

function describeAnswer(a: FolderAnswer | undefined | null): string {
  if (!a || typeof a !== 'object') return 'no answer'
  if ('remove' in a) return 'removing the entry'
  if ('notNow' in a) return '--not-now'
  const parts: string[] = []
  if (a.mode === 'remote-only') parts.push('--remote-only')
  // A scope that does not fit the grammar is not echoed: it came from a
  // command line or a nonce file, and this text is shown to an agent.
  if (a.scope !== undefined) parts.push(`--scope ${scopeArg(a.scope) ?? '<scope>'}`)
  else if (a.mode !== undefined && a.mode !== 'remote-only') parts.push(`--${a.mode}`)
  if (a.trusted === true) parts.push('--trusted')
  if (a.trusted === false) parts.push('--no-trusted')
  return parts.join(' ') || 'no answer'
}

export interface SetFolderOptions {
  /** Scopes of the stores configured in config.yaml — a shared scope must be one of them. */
  configuredScopes: string[]
  /**
   * Scopes served by a writable url (remote) store. A `remote-only` entry's
   * scope must be one of them; absent means none, so remote-only is refused.
   */
  remoteScopes?: string[]
  /**
   * The configured (expanded) stores. With them a `project:` scope is
   * checked like write routing checks it (`isLocalOnlyScope`, the one
   * resolver): a project scope a server serves or withholds must be one of
   * `configuredScopes`. Without them every `project:` scope is local.
   * `Plur.setFolder` passes them.
   */
  stores?: readonly StoreEntry[]
  /** Present when the write comes from the ask flow. */
  nonce?: string
  /**
   * The git default scopes the folder question was resolved with, so a
   * nonce-redeemed write sees the folder's policy as the question did.
   */
  gitScopes?: readonly GitScopeSource[]
  /**
   * The session the redeeming command runs in, when its host says so
   * (PLUR_FOLDER_SESSION). Only that session's nonces are
   * consulted, and a session-bound nonce needs it.
   */
  session?: string
  home?: string
  now?: number
  /**
   * Record `folder` as a literal folder even when its name contains `*` or
   * `?` (`plur remote` records the current folder this way). Without it such
   * a path is stored as a glob, as `plur folders set` intends.
   */
  literal?: boolean
  /**
   * Refuse (FolderMapError 'covers-home', nothing written) when the path this
   * write records is the home folder, a filesystem root or an ancestor of the
   * home: such an entry would cover every folder under it. Checked under the
   * folder-map lock on the key actually written, so a folder swapped for a
   * symlink to the home after the caller's own check is still refused.
   * `plur remote` sets it.
   */
  refuseCoveringHome?: boolean
}

/**
 * True when `dir` is `home`, a filesystem root, or an ancestor of `home`.
 * `dir` is compared as given (resolved) and canonicalised, against the home
 * as given and canonicalised, so a symlink, `..` or another letter case does
 * not hide it.
 */
export function coversHomeOrRoot(dir: string, home: string = homedir()): boolean {
  const dirs = new Set([resolve(dir), canonicalize(dir)])
  const homes = new Set([resolve(home), canonicalize(home)])
  for (const d of dirs) {
    if (dirname(d) === d) return true // a root: its parent is itself
    for (const h of homes) {
      const rel = relative(d, h)
      if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) return true
    }
  }
  return false
}

/**
 * THE default scope of a workspace, shared by the MCP server and the CLI. Each
 * input is realpath-resolved and must be `on` with a scope (map's, else a trusted
 * `.plur.yaml`'s), all the SAME. Otherwise null — no scope, no fallback — incl. no
 * inputs, mixed/missing scopes, `off`/`ask`, home or above or a filesystem root,
 * or any resolution error.
 */
export function workspaceFolderScope(inputs: string[], policyOf: (dir: string) => FolderPolicy): string | null {
  const decision = workspaceScopeDecision(inputs, policyOf)
  return decision.kind === 'agreed' ? decision.scope : null
}

export type WorkspaceScopeDecision =
  | { kind: 'agreed'; scope: string }
  | { kind: 'none' }
  | { kind: 'disagree'; roots: Array<{ root: string; scope: string | null }> }

/** Preserve every root's destination so an ambiguous write can ask for a choice. */
export function workspaceScopeDecision(inputs: string[], policyOf: (dir: string) => FolderPolicy): WorkspaceScopeDecision {
  if (inputs.length === 0) return { kind: 'none' }
  const roots: Array<{ root: string; scope: string | null }> = []
  for (const input of inputs) {
    let dir: string
    try { dir = realpathSync.native(input) } catch { return { kind: 'none' } }
    try { if (coversHomeOrRoot(dir)) return { kind: 'none' } } catch { return { kind: 'none' } }
    let policy: FolderPolicy
    try { policy = policyOf(dir) } catch { return { kind: 'none' } }
    if (policy.mode !== 'on') return { kind: 'none' }
    roots.push({ root: dir, scope: policy.scope || null })
  }
  const scopes = new Set(roots.map(r => r.scope))
  if (scopes.size > 1) return { kind: 'disagree', roots }
  const scope = roots[0].scope
  return scope === null ? { kind: 'none' } : { kind: 'agreed', scope }
}

function hasGlob(p: string): boolean {
  return firstGlobIndex(p) !== -1
}

/**
 * The path a CLI write records: literal folders are canonicalised, globs kept
 * as typed. A relative glob is recorded from the folder it was typed in.
 */
export function folderEntryKey(folder: string, home: string = homedir(), literal = false): string {
  if (literal || !hasGlob(folder)) return canonicalize(expandHome(folder, home))
  if (!folderEntryIsRelative({ path: folder })) return folder
  const cut = Math.max(folder.lastIndexOf('/', firstGlobIndex(folder)), folder.lastIndexOf(sep, firstGlobIndex(folder)))
  return cut === -1 ? join(canonicalize('.'), folder) : canonicalize(folder.slice(0, cut)) + folder.slice(cut)
}

function entryIsFolder(e: FolderEntry, folder: string, raw: string, target: string, home: string): boolean {
  return (e.path === folder && !entryIsGlob(e)) ||
    (!entryIsGlob(e) && (resolve(expandHome(e.path, home)) === raw || entryForms(e.path, home, false, e.literal === true).includes(target)))
}

/**
 * True when stored entry form `form` names folder `target` (canonical, existing)
 * and differs only in letter case. Each differing component must be the SAME
 * directory entry (device + inode by lstat, as bigints) under the target's canonical
 * parent — on case-sensitive filesystems the two spellings can be siblings, and a
 * match would move an `off` or trust grant. lstat never follows links. Any error: false.
 */
function sameFolderIgnoringCase(form: string, target: string): boolean {
  if (form === target || form.toLowerCase() !== target.toLowerCase()) return false
  const a = form.split(sep)
  const b = target.split(sep)
  if (a.length !== b.length) return false
  for (let i = 0; i < b.length; i++) {
    if (a[i] === b[i]) continue
    const prefix = b.slice(0, i)
    try {
      const x = lstatSync([...prefix, b[i]].join(sep) || sep, { bigint: true })
      const y = lstatSync([...prefix, a[i]].join(sep) || sep, { bigint: true })
      if (x.dev !== y.dev || x.ino !== y.ino) return false
    } catch {
      return false
    }
  }
  return true
}

/**
 * The entry a CLI edit of `folder` refers to. A checked folder is canonical
 * in its ON-DISK case, so an entry recorded in another case (by hand, or from
 * a mis-cased typed path) does not equal it. On a
 * case-insensitive filesystem such an entry is still this folder's entry, so
 * an edit or removal must find it rather than add a second entry beside it.
 * Compared as written apart from letter case — never resolved on disk.
 */
function findEntryIndex(
  entries: FolderEntry[], folder: string, key: string, home: string, literal = false,
): { applied: number[]; nameOnly: number[] } {
  // A glob edit (not a literal one) names only the glob entry as typed.
  // A relative one an older PLUR stored as typed is this pattern's too, but its
  // grant counts for nothing, so it is not carried over.
  if (!literal && hasGlob(folder)) {
    const hits = (p: string) => entries.flatMap((e, i) => (e.path === p ? [i] : []))
    return { applied: hits(key), nameOnly: key === folder ? [] : hits(folder) }
  }
  const raw = resolve(expandHome(folder, home))
  // The folder as this write resolved it, once: a link in the typed path may
  // be swapped at any moment, and the nonce was checked against this one.
  const target = key
  // EVERY entry for this folder, not just the first: a second entry would
  // keep a decision the user just changed (a revoked grant, a replaced `off`).
  //
  // `applied`: the entry covers the canonical target under the strict,
  // fail-closed comparison, so its `trusted` and `scope` are in effect now.
  // `nameOnly`: the entry names the folder only by another spelling — as
  // typed, through a symlink, or in another letter case (identity-checked).
  // The strict comparison never matched it, so its grant and scope
  // never applied; only an `off` did, through the loose match `off` uses.
  const applied: number[] = []
  const nameOnly: number[] = []
  entries.forEach((e, i) => {
    // A literal entry is a plain folder even when its name has `*`/`?`.
    const lit = e.literal === true
    if (!entryIsGlob(e) && entryForms(e.path, home, false, lit).includes(target)) applied.push(i)
    else if (entryIsFolder(e, folder, raw, target, home) ||
      (!entryIsGlob(e) && entryForms(e.path, home, false, lit).some(f => sameFolderIgnoringCase(f, target)))) nameOnly.push(i)
  })
  return { applied, nameOnly }
}

/** The most restrictive of the modes: off, then ask, then remote-only, then on. */
function mostRestrictive(modes: Array<FolderMode | undefined>): FolderMode | undefined {
  for (const m of ['off', 'ask', 'remote-only', 'on'] as const) if (modes.includes(m)) return m
  return undefined
}

/** The keys of an entry PLUR decides; any other is the user's. */
const OWN_KEYS: ReadonlySet<string> = new Set(['path', 'plur', 'scope', 'trusted', 'literal'])

function loadForWrite(root: string): { map: FolderMap; source: MapSource } {
  const r = load(root)
  if (r.malformed) {
    const why = r.error?.problem ? ` — ${r.error.problem}` : ''
    const how = r.error?.fixable ? 'run `plur folders repair` to fix it' : 'fix it by hand (`plur folders repair` re-checks it)'
    throw new FolderMapError('malformed', `${folderMapPath(root)} cannot be used${why}; ${how} before writing (nothing was changed).`)
  }
  return { map: r.map, source: r.source ?? null }
}

/**
 * Create or update the entry for `folder` (under the folder-map lock). See
 * setFolderEntryUnlocked for the rules.
 */
export function setFolderEntry(root: string, folder: string, change: FolderChange, opts: SetFolderOptions): FolderEntry {
  return changeMap(root, () => setFolderEntryUnlocked(root, folder, change, opts))
}

/**
 * Create or update the entry for `folder`. `mode`/`scope` set the decision;
 * `--scope` alone means on, and is written as `plur: on` next to the scope.
 * Returns the entry as written.
 */
function setFolderEntryUnlocked(root: string, folder: string, change: FolderChange, opts: SetFolderOptions): FolderEntry {
  const home = opts.home ?? homedir()
  if (change.mode === undefined && change.scope === undefined && change.trusted === undefined) {
    throw new FolderMapError('invalid', 'Nothing to set: pass --scope <s>, --on, --off, --ask, --remote-only --scope <s>, --trusted or --no-trusted.')
  }
  // remote-only: the folder's memory lives on the
  // team server, in exactly this scope, so the scope is required and must be
  // served by a configured url store — reusing the shared-scope refusal below.
  if (change.mode === 'remote-only') {
    if (change.scope === undefined) {
      throw new FolderMapError('invalid', '--remote-only needs --scope <s>: the team scope this folder\'s memory goes to.')
    }
    if (!(opts.remoteScopes ?? []).includes(change.scope)) {
      throw new FolderMapError('scope-unconfigured',
        `${escapedPath(change.scope)} is not served by a remote store (a url store in config.yaml), so a remote-only ` +
        `folder would have nowhere to keep its memory. Add the team store first (plur remote / plur stores add), then retry.`)
    }
  }
  // A team scope that is meant to reach a store (group:, org:, team:, ...)
  // must name one that is configured, or a typo silently stays local.
  // A project:* scope write routing keeps local (isLocalOnlyScope with the
  // configured stores, exact match) needs none; one a company server
  // withholds is refused with its own message.
  const stores = opts.stores ?? []
  if (change.scope !== undefined && isSharedScope(change.scope) && !isLocalOnlyScope(change.scope, stores) &&
      !opts.configuredScopes.includes(change.scope)) {
    const target = resolveScopeTarget(change.scope, stores)
    if (target.kind === 'unauthorized') {
      throw new FolderMapError('scope-unconfigured',
        `"${change.scope}" is not granted to you on ${target.server}; memories would stay local. ` +
        'Ask an admin for access, or pick a granted scope (plur stores list).')
    }
    throw new FolderMapError('scope-unconfigured',
      `"${change.scope}" is a team scope with no store configured in config.yaml, so memories would stay local. ` +
      `Add the store first (plur stores add / plur scopes register), then retry.`)
  }
  // Refuse a malformed map and check the nonce first, but CONSUME the nonce
  // only after the map is saved: a refused or failed write never burns it.
  const { map, source } = loadForWrite(root)
  const literal = opts.literal === true
  const key = folderEntryKey(folder, home, literal)
  const consume = opts.nonce !== undefined ? verifyNonceForKey(root, opts.nonce, key, change, opts.now, opts.session) : null
  if (consume) refuseIfDecided(root, folder, key, home, opts.gitScopes)
  const { applied, nameOnly } = findEntryIndex(map.folders, folder, key, home, literal)
  // Every entry for this folder merges into ONE, keeping what is in effect except
  // what this change sets:
  //  - path, `trusted`, `scope` and the user's own keys come ONLY from entries
  //    that applied (scope via `mostSpecific`, so a merge never reroutes writes;
  //    which of their spellings and places is kept changes nothing, because
  //    `mostSpecific` ranks them alike); none → canonical key only.
  //  - name-only matches (spelling, symlink, case) contribute their mode at most.
  //  - mode = most restrictive of applied modes and name-only `off`/`ask`; a mode this
  //    change sets wins, and `--scope` without a mode means `on`.
  const appliedEntries = applied.map(i => ({ e: map.folders[i], i }))
  const grantedPaths = [...applied, ...nameOnly].filter(i => map.folders[i].trusted === true).map(i => map.folders[i].path)
  const nameOnlyGrants = nameOnly.filter(i => map.folders[i].trusted === true).map(i => map.folders[i].path)
  const entry: FolderEntry = { path: appliedEntries[0]?.e.path ?? key }
  // The merged path stays a literal folder when it has `*`/`?` and
  // either this edit is literal or the applied entry it came from was.
  if (hasGlob(entry.path) && (literal || appliedEntries[0]?.e.literal === true)) entry.literal = true
  // The refusal holds on the path this write records, computed
  // here under the lock — not on a check the caller made before it.
  if (opts.refuseCoveringHome) {
    const written = new Set([key, entry.path].filter(p => literal || entry.literal === true || !hasGlob(p)).map(p => expandHome(p, home)))
    for (const p of written) {
      if (coversHomeOrRoot(p, home)) {
        throw new FolderMapError('covers-home',
          `${p} is your home folder, a filesystem root or a folder above your home, and an entry for it would cover ` +
          'every folder under it; nothing was changed.')
      }
    }
  }
  if (appliedEntries.some(c => c.e.trusted === true)) entry.trusted = true
  const scope = mostSpecific(appliedEntries.filter(c => c.e.scope !== undefined), home)?.scope
  if (scope !== undefined) entry.scope = scope
  // A name-only entry can only make the mode MORE restrictive: its `on` never
  // applied (only `off` matches loosely), so it must not become the mode.
  const mode = mostRestrictive([
    ...applied.map(i => map.folders[i].plur),
    ...nameOnly.map(i => map.folders[i].plur).filter(m => m !== 'on'),
  ])
  if (mode !== undefined) entry.plur = mode
  // `--scope` alone on a folder that is remote-only through a PARENT entry
  // (a glob or an ancestor): the exact entry this write makes must not turn
  // it back into local memory. The decision in effect is read from the map as it is now.
  if (change.scope !== undefined && change.mode === undefined && entry.plur !== 'remote-only' && entry.plur !== 'off') {
    let inherited: FolderPolicy | null = null
    try { inherited = resolveFolderPolicy(key, { root, home, readOnly: true }) } catch { inherited = null }
    if (inherited?.mode === 'remote-only') entry.plur = 'remote-only'
  }
  // Trusting a folder under an `ask` answers that ask ("yes, and trust"), and
  // an entry that only trusts would not, so the answer is written out.
  if (change.trusted === true && change.mode === undefined && entry.plur === undefined) {
    let inherited: FolderPolicy | null = null
    try { inherited = resolveFolderPolicy(key, { root, home, readOnly: true }) } catch { inherited = null }
    if (inherited?.mode === 'ask' && inherited.source === 'map') entry.plur = 'on'
  }
  if (change.scope !== undefined) {
    entry.scope = change.scope
    if (change.mode === undefined && entry.plur === 'remote-only') {
      // `--scope X` alone on a remote-only folder
      // changes only the scope. It must never silently switch the folder back
      // to local memory; leaving remote-only takes --on/--off/--ask or rm. The
      // new scope must be served by a url store, like any remote-only scope.
      if (!(opts.remoteScopes ?? []).includes(change.scope)) {
        // The folder as data, and a command only for a folder the folder
        // question could offer one for.
        throw new FolderMapError('scope-unconfigured',
          `${escapedPath(change.scope)} is not served by a remote store (a url store in config.yaml), and ` +
          `${escapedPath(folder)} is remote-only, so its memory would have nowhere to go; nothing was changed. ` +
          (folderCommandOfferable(folder)
            ? `To keep memory on this machine there instead, say so: ${plurCommand(['folders', 'set', folder, '--on'])}.`
            : 'To keep memory on this machine there instead, change its entry to plur: on (plur folders list).'))
      }
    // `--scope` alone means on, written as a literal `plur: on`: the
    // folder resolves exactly as with no `plur:` line, but `plur folders
    // repair` only repairs a file whose `on` entries say so in their own lines.
    } else if (change.mode === undefined) entry.plur = 'on'
  }
  if (change.mode !== undefined) entry.plur = change.mode
  if (change.trusted === true) entry.trusted = true
  if (change.trusted === false) delete entry.trusted
  // Keys in the order the in-place editor writes them (path, plur, scope,
  // trusted, literal), so a first write and a repeated one give the same text.
  for (const k of ['plur', 'scope', 'trusted', 'literal'] as const) {
    if (k in entry) { const v = entry[k]; delete entry[k]; (entry as unknown as Record<string, unknown>)[k] = v }
  }
  for (const { e } of appliedEntries) for (const [k, v] of Object.entries(e)) if (!(k in entry) && !OWN_KEYS.has(k)) (entry as unknown as Record<string, unknown>)[k] = v
  const matched = [...applied, ...nameOnly]
  // What changed, so the file's other lines stay as the user wrote them.
  const edit: FolderMapEdit = { count: map.folders.length, replace: new Map(), append: [] }
  if (matched.length) {
    const at = Math.min(...matched)
    for (const i of matched) edit.replace.set(i, i === at ? entry : null)
    map.folders = map.folders.flatMap((e, i) => (i === at ? [entry] : matched.includes(i) ? [] : [e]))
  } else {
    map.folders.push(entry)
    edit.append.push(entry)
  }
  // trust.yaml, for adapters on the previous core (see addLegacyTrustEntry). A
  // revocation goes there BEFORE the map: if the second write fails, the
  // map still shows the grant and the same command, run again, finishes it.
  if (change.trusted === false) {
    // The folder's own line, and the line of every matched entry that held a
    // grant (applied or name-only), as `rm` does.
    for (const p of [folder, key, ...grantedPaths]) removeLegacyTrustEntryUnlocked(root, p, home)
  } else {
    // A grant that matched only by name never applied and is merged away
    // here, so its line goes too: the whole folder's, or, when another entry
    // does trust the folder, only the line with exactly that spelling.
    for (const p of nameOnlyGrants) removeLegacyTrustEntryUnlocked(root, p, home, entry.trusted === true)
  }
  saveFolderMap(root, map, edit, source)
  // The nonce is used up as soon as the map is saved — the
  // decision it authorised is now recorded — and BEFORE a grant's trust.yaml write.
  // If that write then fails, the caller sees the error and a retry needs a
  // fresh ask; the nonce is never left valid for a second use.
  consume?.()
  // Dual-write (see addLegacyTrustEntry): keep trust.yaml in step for
  // adapters on the previous core.
  if (change.trusted === true && !entryIsGlob(entry)) addLegacyTrustEntryUnlocked(root, entry.path)
  return cleanEntry(entry)
}

/**
 * A folder question is shown only while the user has not decided the folder:
 * it is `ask`, or `on` only because an untrusted `.plur.yaml` was set aside
 * (`reason: 'untrusted-plur-yaml'`, the trust question). Its nonce answers
 * that question. Refuse the nonce-redeemed write when the folder has been
 * decided another way since (by hand, or by a parent entry): nothing is
 * written and the nonce is not consumed. "Not now" writes nothing and is not
 * checked here.
 */
function refuseIfDecided(root: string, folder: string, key: string, home: string, gitScopes?: readonly GitScopeSource[]): void {
  // By the path as typed too: an `off` can cover only that spelling.
  const policy = [key, expandHome(folder, home)].map(f => resolveFolderPolicy(f, { root, home, readOnly: true, ...(gitScopes ? { gitScopes } : {}) }))
    .find(p => p.mode !== 'ask' && p.reason !== 'untrusted-plur-yaml')
  if (!policy) return
  throw new FolderMapError('nonce-stale',
    `${escapedPath(folder)} was decided another way after this question was shown (memory there is now ${policy.mode}), ` +
    'so this answer no longer applies; nothing was changed. See plur folders list, or change it by hand with plur folders set.')
}

/**
 * Remove the entry for `folder` (exact entry, not a covering one), and the
 * folder's line in the legacy trust.yaml. Returns whether either was there. A `nonce` (from the ask flow) is checked like
 * `setFolderEntry`'s and consumed only when an entry was removed and saved.
 */
export function removeFolderEntry(
  root: string, folder: string, home: string = homedir(), opts?: { nonce?: string; now?: number; session?: string; gitScopes?: readonly GitScopeSource[] },
): boolean {
  return changeMap(root, () => removeFolderEntryUnlocked(root, folder, home, opts))
}

function removeFolderEntryUnlocked(
  root: string, folder: string, home: string, opts?: { nonce?: string; now?: number; session?: string; gitScopes?: readonly GitScopeSource[] },
): boolean {
  const { map, source } = loadForWrite(root)
  const key = folderEntryKey(folder, home)
  const consume = opts?.nonce !== undefined ? verifyNonceForKey(root, opts.nonce, key, { remove: true }, opts.now, opts.session) : null
  if (consume) refuseIfDecided(root, folder, key, home, opts?.gitScopes)
  const { applied, nameOnly } = findEntryIndex(map.folders, folder, key, home)
  const matched = [...applied, ...nameOnly]
  const removed = map.folders.filter((_, i) => matched.includes(i))
  // Removing a trusted entry is a revocation: trust.yaml first, as in a set,
  // for EVERY removed entry that held a grant, applied or name-only, and for
  // the folder itself, whose line an interrupted removal may have left.
  // Only ever a removal, never an addition.
  let line = false
  for (const p of [folder, key, ...removed.filter(e => e.trusted === true).map(e => e.path)]) {
    if (removeLegacyTrustEntryUnlocked(root, p, home)) line = true
  }
  if (matched.length === 0) return line
  const edit: FolderMapEdit = { count: map.folders.length, replace: new Map(matched.map(i => [i, null])), append: [] }
  map.folders = map.folders.filter((_, i) => !matched.includes(i))
  saveFolderMap(root, map, edit, source)
  consume?.()   // consumed once the map is saved
  return true
}

/**
 * Clear `trusted` on the exact entry for `folder`; an entry left with no
 * decision is removed. Returns whether a grant was removed.
 */
export function clearFolderTrust(root: string, folder: string, home: string = homedir()): boolean {
  return changeMap(root, () => clearFolderTrustUnlocked(root, folder, home))
}

function clearFolderTrustUnlocked(root: string, folder: string, home: string): boolean {
  const { map, source } = loadForWrite(root)
  let changed = false
  const cleared: string[] = []
  const raw = resolve(expandHome(folder, home))
  const target = canonicalize(raw)
  // The changed entries, so the file's other lines stay.
  const edit: FolderMapEdit = { count: map.folders.length, replace: new Map(), append: [] }
  map.folders = map.folders.filter((e, i) => {
    // Also an entry for this folder recorded in another letter case, checked
    // for identity like findEntryIndex's fallback. Its grant never
    // applied, but `plur untrust` must still clear it and say so.
    const hit = e.trusted === true && (entryIsFolder(e, folder, raw, target, home) ||
      (!entryIsGlob(e) && entryForms(e.path, home, false, e.literal === true).some(f => sameFolderIgnoringCase(f, target))))
    if (!hit) return true
    changed = true
    cleared.push(e.path)
    delete e.trusted
    const kept = e.plur !== undefined || e.scope !== undefined
    edit.replace.set(i, kept ? e : null)
    return kept
  })
  if (changed) {
    // trust.yaml first, as in a set: for EVERY cleared entry, applied or
    // name-only (untrustDirectory also removes the line for the folder as given).
    for (const p of cleared) removeLegacyTrustEntryUnlocked(root, p, home)
    saveFolderMap(root, map, edit, source)
  }
  return changed
}

/**
 * DUAL-WRITE. While any
 * published adapter still reads trust.yaml — the opencode plugin pins the
 * pre-folder-map core — every grant is also recorded there, in that file's own
 * format, and every revocation removes it there (removeLegacyTrustEntry).
 * Because revocations land in both files, a downgrade or a re-import cannot
 * resurrect a revoked grant. Globs are not written: the old reader matches
 * literal folders only. Drop the dual-write once every adapter is on this core.
 */
function addLegacyTrustEntryUnlocked(root: string, path: string): void {
  const entries = readLegacyTrustEntries(root)
  if (entries.includes(path)) return
  atomicWrite(legacyTrustPath(root), yaml.dump({ version: 1, trusted: [...entries, path].sort() }))
}

function nativeRealpath(p: string): string | null {
  try { return realpathSync.native(p) } catch { return null }
}

/**
 * Whether a trust.yaml `line` names the same folder as `folder`, for a
 * REVOCATION. It uses the map's own matcher: `~` expands against
 * the home (as given and canonical), and each side is also compared in its
 * canonical and on-disk forms, so a differently-cased line on a
 * case-insensitive filesystem goes too. Matching wide is the safe direction
 * here — this only ever REMOVES a grant — but never across folders: a line
 * differing only in letter case must be the SAME directory entry (the
 * identity check), so a case-sensitive volume keeps a sibling's grant.
 */
function namesSameFolder(line: string, folder: string, home: string): boolean {
  if (hasGlob(line)) return false
  const f = expandHome(folder, home)
  const targets = [resolve(f), canonicalize(f), nativeRealpath(f)].filter((x): x is string => !!x)
  const forms = entryForms(line, home, true)
  for (const form of [...forms]) {
    const n = nativeRealpath(form)
    if (n) forms.push(n)
  }
  // Case is never folded blindly: on a case-sensitive volume `Proj`
  // and `pROJ` can be two folders, and revoking one must not remove the
  // other's grant. A differently-cased line that exists resolves to the
  // on-disk case above; anything else must pass the identity check.
  const same = (a: string, b: string) => norm(a, 'linux') === norm(b, 'linux') || sameFolderIgnoringCase(a, b)
  return forms.some(a => targets.some(b => same(a, b)))
}

/**
 * Remove the grant for `folder` from the legacy `trust.yaml`, if it lists
 * one (the stored string, its plain spelling, or its canonical form). Without
 * this, a downgrade (an older CLI or MCP reading trust.yaml) or a re-import
 * after folders.yaml is deleted would bring a revoked grant back. Removal is
 * fail-safe. Returns whether an entry was removed. Throws on a write error so a revocation never silently half-applies.
 */
export function removeLegacyTrustEntry(root: string, folder: string, home: string = homedir()): boolean {
  return locked(root, () => removeLegacyTrustEntryUnlocked(root, folder, home))
}

/** `exact`: only the line with exactly this text. */
function removeLegacyTrustEntryUnlocked(root: string, folder: string, home: string, exact = false): boolean {
  const file = legacyTrustPath(root)
  if (!existsSync(file)) return false
  const entries = readLegacyTrustEntries(root)
  const kept = entries.filter(t => exact ? t !== folder : !namesSameFolder(t, folder, home))
  if (kept.length === entries.length) return false
  atomicWrite(file, yaml.dump({ version: 1, trusted: kept }))
  return true
}

// ---------------------------------------------------------------------------
// Nonces for writes from the ask flow.
// ---------------------------------------------------------------------------

/** How long an unconsumed nonce lives if its session never reports its end. */
export const FOLDER_NONCE_TTL_MS = 24 * 60 * 60 * 1000

/**
 * `session_bound`: the nonce works only from the session it was issued in,
 * named by the redeeming command. Set by an issuer whose
 * host passes the session to the commands the agent runs (the opencode
 * plugin, through shell.env). The editor hooks' hosts cannot, so theirs are
 * unbound and work from any shell.
 */
interface NonceRecord { nonce: string; folder: string; answer?: FolderAnswer; issued_at: number; session_bound?: boolean }
/**
 * `host_pid`: the process that asked, recorded by an issuer that lives
 * in the editor's own process (the opencode plugin), so the PLUR MCP server
 * that editor started can show that same question instead of a second one
 * (hostFolderNonces).
 */
interface NonceFile {
  session: string; nonces: NonceRecord[]; host_pid?: number; host_started?: number
  /** The "not now" nonces the user's command consumed, and when: the only record that the answer was given. */
  not_now?: Array<{ nonce: string; at: number }>
}

/**
 * The process that asked a folder question: its id and when it
 * started (ms since the epoch). The start time tells a reused process id
 * from the process that asked.
 */
export interface FolderAskHost { pid: number; startedAt: number }

/** How far a host's start time, as measured by a child (`ps` etime, whole seconds), may differ from its own. */
export const FOLDER_HOST_START_TOLERANCE_MS = 3000

function nonceDir(root: string): string {
  return folderCodeDir(root)
}

/** Clock skew tolerated for an `issued_at` in the future. */
const NONCE_FUTURE_SKEW_MS = 60_000

/** Within its lifetime: neither past the TTL nor dated in the future, where it would have no end. */
function liveAt(issued: number, now: number): boolean {
  return now - issued <= FOLDER_NONCE_TTL_MS && issued - now <= NONCE_FUTURE_SKEW_MS
}

function unusableNonceDir(root: string): FolderMapError {
  return new FolderMapError('nonce-store',
    `${escapedPath(nonceDir(root))} holds the folder question's one-time codes and must be a folder of yours that nobody else can write to ` +
    '(not a symlink); it is not, so no code was issued or accepted and nothing was changed. Remove it, and the next question creates it again.')
}

/** The nonce files' names; none for a missing folder, or one whose contents are not to be believed. */
function nonceFileNames(root: string): string[] {
  if (!isPrivateDir(nonceDir(root))) return []
  try { return readdirSync(nonceDir(root)).filter(f => f.endsWith('.yaml')) } catch { return [] }
}

function nonceFile(root: string, sessionId: string): string {
  return join(nonceDir(root), `${safeSessionKey(sessionId)}.yaml`)
}

function readNonceFile(file: string): NonceFile | null {
  try {
    const raw = yaml.load(readFileSync(file, 'utf8')) as NonceFile | null
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.nonces)) return null
    // Only well-formed records: a null or garbage
    // record in one hand-edited or corrupted file must not make every
    // session's folder answer fail with a TypeError.
    const nonces = raw.nonces.filter((r: unknown): r is NonceRecord =>
      !!r && typeof r === 'object' &&
      typeof (r as NonceRecord).nonce === 'string' &&
      typeof (r as NonceRecord).folder === 'string' &&
      typeof (r as NonceRecord).issued_at === 'number')
    const host = (raw as { host_pid?: unknown }).host_pid
    const started = (raw as { host_started?: unknown }).host_started
    return {
      session: typeof raw.session === 'string' ? raw.session : '',
      nonces,
      ...(typeof host === 'number' && Number.isInteger(host) && host > 0 ? { host_pid: host } : {}),
      ...(typeof started === 'number' && Number.isFinite(started) ? { host_started: started } : {}),
      ...(Array.isArray(raw.not_now)
        ? { not_now: raw.not_now.filter(r => !!r && typeof r.nonce === 'string' && typeof r.at === 'number') }
        : {}),
    }
  } catch {
    return null
  }
}

function writeNonceFile(file: string, data: NonceFile): void {
  if (data.nonces.length === 0 && !data.not_now?.length) { rmSync(file, { force: true }); return }
  atomicWrite(file, yaml.dump(data), { mode: 0o600 })
}

/**
 * Issue a single-use nonce letting `sessionId`'s ask flow record exactly `answer`
 * for exactly `folder` (one nonce per offered answer; `{ mode: 'on' }` does not
 * authorise `--trusted`, `--off`, another scope or `rm`). The folder is keyed as a
 * write records it (folderEntryKey), which verifyFolderNonce compares; `literal`
 * must match the write's own `literal` option.
 */
export function issueFolderNonce(
  root: string, sessionId: string, folder: string, answer: FolderAnswer, now: number = Date.now(),
  options: { home?: string; literal?: boolean; bindSession?: boolean; host?: FolderAskHost } = {},
): string {
  if (answerKey(answer) === null) throw new FolderMapError('invalid', 'A folder nonce needs the answer it authorises.')
  const key = folderEntryKey(folder, options.home ?? homedir(), options.literal === true)
  return locked(root, () => issueFolderNonceUnlocked(root, sessionId, key, answer, now, options.bindSession === true, options.host))
}

function issueFolderNonceUnlocked(root: string, sessionId: string, key: string, answer: FolderAnswer, now: number, bound: boolean, host?: FolderAskHost): string {
  // Twice: the first call creates the folder, and only then can its drive be
  // seen to keep no modes, which moves the codes elsewhere (folderCodeDir).
  if (!ensurePrivateDir(nonceDir(root)) && !ensurePrivateDir(nonceDir(root))) throw unusableNonceDir(root)
  // Orphans of sessions whose end was never reported go first.
  sweepFolderNoncesUnlocked(root, now)
  const file = nonceFile(root, sessionId)
  const data = readNonceFile(file) ?? { session: safeSessionKey(sessionId), nonces: [] }
  // The file is this session's by its name; a wrong `session:` field (hand
  // edited) would make every nonce issued into it refused.
  data.session = safeSessionKey(sessionId)
  if (host && Number.isInteger(host.pid) && host.pid > 0 && Number.isFinite(host.startedAt)) {
    data.host_pid = host.pid
    data.host_started = Math.round(host.startedAt)
  }
  const nonce = randomBytes(16).toString('hex')
  // The same key a write of this folder records: `~` expands
  // to the home, a literal folder is canonicalised, a glob is kept as typed.
  data.nonces.push({ nonce, folder: key, answer: cleanAnswer(answer), issued_at: now, ...(bound ? { session_bound: true } : {}) })
  writeNonceFile(file, data)
  return nonce
}

/** Only the fields an answer has, so the nonce file holds nothing else. */
function cleanAnswer(a: FolderAnswer): FolderAnswer {
  if ('remove' in a) return { remove: true }
  if ('notNow' in a) return { notNow: true }
  return {
    ...(a.mode !== undefined ? { mode: a.mode } : {}),
    ...(a.scope !== undefined ? { scope: a.scope } : {}),
    ...(a.trusted !== undefined ? { trusted: a.trusted } : {}),
  }
}

/**
 * True while `nonce` is still in `sessionId`'s nonce file: issued, not yet
 * consumed, and the session not ended. An unreadable file answers false.
 */
export function folderNonceOutstanding(root: string, sessionId: string, nonce: string): boolean {
  if (!isPrivateDir(nonceDir(root))) return false
  const data = readNonceFile(nonceFile(root, sessionId))
  return !!data && data.nonces.some(r => r.nonce === nonce)
}

/**
 * True when the user answered "not now" with `nonce`: `plur folders set
 * --not-now` consumed it. A nonce that is merely gone (swept, or its session
 * ended) is no answer.
 */
export function folderNotNowGiven(root: string, sessionId: string, nonce: string): boolean {
  if (!isPrivateDir(nonceDir(root))) return false
  return !!readNonceFile(nonceFile(root, sessionId))?.not_now?.some(r => r.nonce === nonce)
}

/**
 * The "not now" answer of the MCP folder question: verify `nonce`
 * as issued for `{ notNow: true }` on exactly `folder` (and, for a
 * session-bound nonce, from its own session), then consume it. Writes
 * nothing to the folder map; the folder stays undecided. Throws
 * FolderMapError as verifyFolderNonce does.
 */
export function answerFolderNotNow(
  root: string, folder: string, nonce: string,
  options: { home?: string; session?: string; now?: number } = {},
): void {
  consumeFolderNonce(root, nonce, folder, { notNow: true }, options.now ?? Date.now(), { home: options.home, session: options.session })
}

/**
 * Delete the nonce files of sessions whose end was never reported (a server
 * killed outright, a missed SessionEnd hook), and the expired records of the
 * others: what is past FOLDER_NONCE_TTL_MS can no longer be redeemed. One
 * dated in the future is refused when redeemed, not deleted here: the clock
 * may have been set back under a live session. A file that cannot be read is judged by its age on disk.
 * Redemption reads every file in the directory, so orphans must not pile up.
 * Runs on every issue, and from the MCP server at start.
 */
export function sweepFolderNonces(root: string, now: number = Date.now()): void {
  if (!existsSync(nonceDir(root))) return
  locked(root, () => sweepFolderNoncesUnlocked(root, now))
}

function sweepFolderNoncesUnlocked(root: string, now: number): void {
  for (const name of nonceFileNames(root)) {
    const file = join(nonceDir(root), name)
    try {
      // A file with no valid record (unreadable, or only garbage) is judged
      // by its age on disk.
      const data = readNonceFile(file)
      if (!data || (data.nonces.length === 0 && !data.not_now?.length)) {
        if (now - statSync(file).mtimeMs > FOLDER_NONCE_TTL_MS) rmSync(file, { force: true })
        continue
      }
      const nonces = data.nonces.filter(r => now - r.issued_at <= FOLDER_NONCE_TTL_MS)
      const notNow = (data.not_now ?? []).filter(r => now - r.at <= FOLDER_NONCE_TTL_MS)
      if (nonces.length === data.nonces.length && notNow.length === (data.not_now?.length ?? 0)) continue
      writeNonceFile(file, { ...data, nonces, not_now: notNow })
    } catch { /* best-effort: a file that vanished or cannot be removed is left */ }
  }
}

/**
 * The outstanding nonces a host process issued for `folder`: from the
 * newest session file whose host is one of `hosts` — the same process id AND
 * the same start time, within FOLDER_HOST_START_TOLERANCE_MS, so a reused id
 * never matches — and that still holds unexpired nonces
 * for exactly that folder (the key a write of it records). Null when there is
 * none. Read-only; consumes nothing.
 */
export function hostFolderNonces(
  root: string, hosts: FolderAskHost[], folder: string, now: number = Date.now(), home: string = homedir(),
): { session: string; nonces: Array<{ nonce: string; answer: FolderAnswer }> } | null {
  if (hosts.length === 0) return null
  const key = folderEntryKey(folder, home, false)
  const names = nonceFileNames(root)
  let best: { session: string; newest: number; nonces: Array<{ nonce: string; answer: FolderAnswer }> } | null = null
  for (const name of names) {
    const data = readNonceFile(join(nonceDir(root), name))
    if (!data || data.host_pid === undefined || data.host_started === undefined || !data.session) continue
    if (!hosts.some(h => h.pid === data.host_pid && Math.abs(h.startedAt - data.host_started!) <= FOLDER_HOST_START_TOLERANCE_MS)) continue
    const live = data.nonces.filter(r => r.folder === key && r.answer && liveAt(r.issued_at, now))
    if (live.length === 0) continue
    const newest = Math.max(...live.map(r => r.issued_at))
    if (!best || newest > best.newest) best = { session: data.session, newest, nonces: live.map(r => ({ nonce: r.nonce, answer: r.answer! })) }
  }
  return best ? { session: best.session, nonces: best.nonces } : null
}

/** The comparable form of a folder answer: the same for every way of writing the same answer. */
export function folderAnswerKey(a: FolderAnswer): string | null {
  return answerKey(a)
}

/** Drop every nonce of `sessionId` — called when the session ends. */
export function endFolderNonceSession(root: string, sessionId: string): void {
  // Nothing is deleted through a symlink or in another user's folder.
  if (isOwnDir(nonceDir(root))) rmSync(nonceFile(root, sessionId), { force: true })
}

/**
 * Verify and consume `nonce` for `answer` on `folder` in one step. See verifyFolderNonce.
 */
export function consumeFolderNonce(
  root: string, nonce: string, folder: string, answer: FolderAnswer, now: number = Date.now(),
  options: { home?: string; literal?: boolean; session?: string } = {},
): void {
  locked(root, () => verifyFolderNonce(root, nonce, folder, answer, now, options.home ?? homedir(), options.literal === true, options.session)())
}

/**
 * Verify `nonce` for `answer` on `folder` and return the function that
 * consumes it, and with it every other nonce of the same question (the same
 * session and folder): one question allows one answer. Writers call that only after their write succeeded, so a
 * failed write never burns the nonce. Throws a FolderMapError when the nonce
 * is unknown (never issued, already used, or its session ended), expired
 * (removed on the spot), or was issued for a different folder or a different
 * answer (left in place, so the answer it was issued for still works). A
 * record with no bound answer (an older format) authorises nothing.
 */
export function verifyFolderNonce(
  root: string, nonce: string, folder: string, answer: FolderAnswer, now: number = Date.now(), home: string = homedir(),
  literal = false, session?: string,
): () => void {
  // Checked against exactly the key the write records. canonicalize(folder)
  // alone would check a quoted `~/x` as `<cwd>/~/x` while it is written as
  // `$HOME/x`, so a nonce for one folder could write another.
  // `literal` is the write's own: a literal write of `sub?`
  // records the canonical folder, so it is checked against that, not `sub?`.
  return verifyNonceForKey(root, nonce, folderEntryKey(folder, home, literal), answer, now, session)
}

/** {@link verifyFolderNonce} for a writer that has already resolved its folder: it checks and writes the same one. */
function verifyNonceForKey(root: string, nonce: string, key: string, answer: FolderAnswer, now: number = Date.now(), session?: string): () => void {
  const dir = nonceDir(root)
  if (existsSync(dir) && !isPrivateDir(dir)) throw unusableNonceDir(root)
  for (const f of nonceFileNames(root)) {
    const file = join(dir, f)
    const data = readNonceFile(file)
    if (!data) continue
    const idx = data.nonces.findIndex(r => r.nonce === nonce)
    if (idx < 0) continue
    const rec = data.nonces[idx]
    // Session binding, checked before anything is
    // consumed or removed, so a refused nonce still works where it belongs.
    const sameSession = session !== undefined && data.session === safeSessionKey(session)
    if ((session !== undefined && !sameSession) || (rec.session_bound === true && !sameSession)) {
      throw new FolderMapError('nonce-session',
        'That nonce belongs to another session (or this command names none); nothing was changed. ' +
        'Run the command from the session that showed it, or decide by hand in a terminal: plur folders set <folder> --on | --off.')
    }
    if (!liveAt(rec.issued_at, now)) {
      data.nonces.splice(idx, 1)
      writeNonceFile(file, data)
      throw new FolderMapError('nonce-expired', 'That nonce has expired; nothing was changed.')
    }
    if (rec.folder !== key) {
      throw new FolderMapError('nonce-folder', `That nonce was issued for ${rec.folder}, not ${key}; nothing was changed.`)
    }
    const bound = answerKey(rec.answer)
    if (bound === null || bound !== answerKey(answer)) {
      throw new FolderMapError('nonce-answer',
        `That nonce was issued for ${describeAnswer(rec.answer)}, not ${describeAnswer(answer)}; nothing was changed.`)
    }
    return () => {
      // Re-read: another writer may have changed this session's file since.
      const fresh = readNonceFile(file)
      if (!fresh) return
      if (!fresh.nonces.some(r => r.nonce === nonce)) return
      fresh.nonces = fresh.nonces.filter(r => r.folder !== rec.folder)
      if ('notNow' in answer) fresh.not_now = [...(fresh.not_now ?? []), { nonce, at: now }]
      writeNonceFile(file, fresh)
    }
  }
  throw new FolderMapError('nonce-unknown', 'Unknown or already-used nonce; nothing was changed.')
}
