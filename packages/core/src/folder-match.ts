import { lstatSync, realpathSync } from 'fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { homedir } from 'os'
import { canonicalize, canonicalSpellings } from './project-config.js'

/**
 * Pure folder-map matching, specificity, entry-form expansion, and
 * case-insensitive identity checks (split from folders.ts).
 */

export type FolderMode = 'on' | 'off' | 'ask' | 'remote-only'

export interface FolderEntry {
  path: string
  plur?: FolderMode
  scope?: string
  trusted?: boolean
  /** Every save goes to `scope`, whatever scope the caller names (scope-lock.ts). Means nothing without `scope`. */
  lock_scope?: boolean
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

export function folderMapPath(root: string): string {
  return join(root, 'folders.yaml')
}

// ---------------------------------------------------------------------------
// Pure matching (no filesystem) — exported for tests, including win32 paths.
// ---------------------------------------------------------------------------

type Platform = NodeJS.Platform

/** Normalise a path for comparison: `/` separators, case-folded on win32, no trailing slash. */
export function normFolderPath(p: string, platform: Platform): string {
  let s = platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p
  while (s.length > 1 && s.endsWith('/') && !/^[a-z]:\/$/i.test(s)) s = s.slice(0, -1)
  return s
}

export function firstGlobIndex(p: string): number {
  const m = /[*?]/.exec(p)
  return m ? m.index : -1
}

export function hasGlob(p: string): boolean {
  return firstGlobIndex(p) !== -1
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
  const p = normFolderPath(pattern, platform)
  const t = normFolderPath(target, platform)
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
  const p = normFolderPath(pattern, platform)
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
export function entryForms(entryPath: string, home: string, lax: boolean, literalPath = false): string[] {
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

export function entryCovers(entry: FolderEntry, targets: string[], home: string, lax: boolean): boolean {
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
export function counted(entries: FolderEntry[]): FolderEntry[] {
  if (!entries.some(folderEntryIsRelative)) return entries
  return entries.flatMap(e => {
    if (!folderEntryIsRelative(e)) return [e]
    const { trusted: _t, scope, ...rest } = e
    return e.plur === undefined || e.plur === 'on' ? [] : [{ ...rest, ...(e.plur === 'remote-only' && scope ? { scope } : {}) }]
  })
}

/** True when the entry's path is read as a glob. */
export function entryIsGlob(e: FolderEntry): boolean {
  return e.literal !== true && hasGlob(e.path)
}

export function mostSpecific(entries: Array<{ e: FolderEntry; i: number }>, home: string): FolderEntry | undefined {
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

/**
 * True when two folder paths name the same folder, compared the way the
 * folder matcher compares them on `platform` (case-folded and with `\\` read
 * as `/` on Windows, exact elsewhere; a trailing separator ignored). Exact:
 * unlike `folderPatternMatches`, a parent does not match its children.
 */
export function sameFolderPath(a: string, b: string, platform: Platform = process.platform): boolean {
  return normFolderPath(a, platform) === normFolderPath(b, platform)
}

/** True when a `trusted: true` entry covers `dir` (canonical target, fail-closed entry forms). */
export function isTrustedInMap(entries: FolderEntry[], dir: string, home: string = homedir()): boolean {
  const target = [canonicalize(dir)]
  return counted(entries).some(e => e.trusted === true && entryCovers(e, target, home, false))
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

export function findOffEntries(entries: FolderEntry[], dir: string, home: string): FolderEntry[] {
  const lax = [...new Set([canonicalize(dir), ...canonicalSpellings(dir), resolve(dir)])]
  return entries.filter(e => e.plur === 'off' || (e.plur === 'remote-only' && folderEntryIsRelative(e)) ?
    entryCovers(e, lax, home, true) || couldMean(e, lax) : false)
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
 * The path a CLI write records: literal folders are canonicalised, globs kept
 * as typed. A relative glob is recorded from the folder it was typed in.
 */
export function folderEntryKey(folder: string, home: string = homedir(), literal = false): string {
  if (literal || !hasGlob(folder)) return canonicalize(expandHome(folder, home))
  if (!folderEntryIsRelative({ path: folder })) return folder
  const cut = Math.max(folder.lastIndexOf('/', firstGlobIndex(folder)), folder.lastIndexOf(sep, firstGlobIndex(folder)))
  return cut === -1 ? join(canonicalize('.'), folder) : canonicalize(folder.slice(0, cut)) + folder.slice(cut)
}

export function entryIsFolder(e: FolderEntry, folder: string, raw: string, target: string, home: string): boolean {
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
export function sameFolderIgnoringCase(form: string, target: string): boolean {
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
export function findEntryIndex(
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
export function mostRestrictive(modes: Array<FolderMode | undefined>): FolderMode | undefined {
  for (const m of ['off', 'ask', 'remote-only', 'on'] as const) if (modes.includes(m)) return m
  return undefined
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
export function namesSameFolder(line: string, folder: string, home: string): boolean {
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
  const same = (a: string, b: string) => normFolderPath(a, 'linux') === normFolderPath(b, 'linux') || sameFolderIgnoringCase(a, b)
  return forms.some(a => targets.some(b => same(a, b)))
}
