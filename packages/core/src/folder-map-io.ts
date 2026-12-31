/**
 * Folder map file I/O: loading, saving, surgical in-place rewriting,
 * repair planning/application, and one-time legacy `trust.yaml` import/revocation.
 */
import { existsSync, readFileSync, lstatSync, realpathSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import yaml from 'js-yaml'
import { walkUpToCeiling } from './fs-walk.js'
import { PlurError } from './errors.js'
import { checkFolderMapText, describeFolderMapIssues, planFolderMapRepair, type FolderMapIssue } from './folder-map-check.js'
import { logger } from './logger.js'
import { atomicWrite } from './atomic-write.js'
import { renderFolderMapText, surgicalFolderMapText } from './folder-map-text.js'
import { plurCommand } from './shell.js'
import { canonicalJson } from './canonical-json.js'
import {
  folderMapPath, namesSameFolder,
  type FolderEntry, type FolderMap,
} from './folder-match.js'
import { FolderMapError, withFolderMapLock } from './folder-nonces.js'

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

/** What a broken folder map is, where, and whether `plur folders repair` can fix it. */
export interface FolderMapProblem extends FolderMapFault {
  /** The problem as a predicate on the file: "<file> <problem>". */
  problem: string
  fixable: boolean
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

/** folders.yaml as it was read: its text, or null when there is no file. */
export type MapSource = { text: string; utf8: boolean } | null

export interface LoadResult {
  map: FolderMap
  malformed: boolean
  error?: Omit<FolderMapFault, 'file'>
  source?: MapSource
}

function legacyTrustPath(root: string): string {
  return join(root, 'trust.yaml')
}

const warned = new Set<string>()
function warnOnce(key: string, msg: string): void {
  if (warned.has(key)) return
  warned.add(key)
  logger.warning(msg)
}

/** The problem with a folders.yaml's text, or its map (strict, pinpointed). */
function parseMapText(text: string): { map: FolderMap } | { issues: FolderMapIssue[] } {
  const check = checkFolderMapText(text)
  if (!check.ok) return { issues: check.issues }
  const folders = (check.raw.folders ?? []) as FolderEntry[]
  return { map: { version: 1, folders } }
}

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
  const cmd = plurCommand(['folders', 'repair'], { store: root }) ?? 'plur folders repair (with --path naming your store)'
  const paused = 'PLUR memory is paused in every folder until the map is fixed.'
  if (fault.fixable === true) return `${paused} Run \`${cmd}\` to see the problem and repair it (it asks first).`
  // When a broken map cannot be fixed automatically, say to fix it by hand instead of pointing at the repair command.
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
  // An empty file or unknown top-level key is always refused as broken by every reader.
  const error = mapErrorOf(file, r.text, parsed.issues, r.utf8)
  warnOnce(`malformed:${file}`, `[plur:folders] ${file} ${problemPhrase(error.problem!)} — ${pausedUntilFixed(root, error)}`)
  return { map: { version: 1, folders: [] }, malformed: true, error }
}

/**
 * Why the folder map cannot be used, or null when it can (or does not exist).
 * Read-only: unlike {@link loadFolderMap} it never imports trust.yaml, so it
 * never writes folders.yaml. For callers that must fail safe on a broken map
 * (the MCP memory tools) instead of reading it as empty.
 */
export function folderMapProblem(root: string): FolderMapProblem | null {
  const file = folderMapPath(root)
  const r = readMapText(file)
  if (r === null) return null
  if ('unreadable' in r) return { file, problem: r.unreadable, fixable: false }
  const parsed = parseMapText(r.text)
  if ('map' in parsed) return null
  // An empty file or unknown top-level key is always refused as broken by every reader.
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

export function loadFolderMapRaw(root: string, readOnly = false): LoadResult {
  const existing = readMapFile(root)
  if (existing) return existing
  // First read: import trust.yaml once, entries kept exactly as written.
  // A read-only caller uses the imported entries in memory and writes nothing.
  const legacy = readLegacyTrustEntries(root)
  const map: FolderMap = { version: 1, folders: legacy.map(path => ({ path, trusted: true })) }
  if (legacy.length > 0 && !readOnly) {
    try {
      // Under the lock, and only if nobody created folders.yaml meanwhile:
      // an import must never overwrite a concurrent writer's map.
      return withFolderMapLock(root, () => {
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
  return loadFolderMapRaw(root, readOnly).map
}

export function loadForWrite(root: string): { map: FolderMap; source: MapSource } {
  const r = loadFolderMapRaw(root)
  if (r.malformed) {
    const why = r.error?.problem ? ` — ${r.error.problem}` : ''
    const how = r.error?.fixable ? 'run `plur folders repair` to fix it' : 'fix it by hand (`plur folders repair` re-checks it)'
    throw new FolderMapError('malformed', `${folderMapPath(root)} cannot be used${why}; ${how} before writing (nothing was changed).`)
  }
  return { map: r.map, source: r.source ?? null }
}

/** A new file: the commented template holding `map`, or null when it does not read back (strictly) as exactly `map`. */
function templateMapText(map: FolderMap): string | null {
  const text = renderFolderMapText(null, map.folders.map(cleanEntry) as unknown as Record<string, unknown>[])
  const back = parseMapText(text)
  if (!('map' in back)) return null
  return canonicalJson(back.map.folders.map(cleanEntry)) === canonicalJson(map.folders.map(cleanEntry)) ? text : null
}

/**
 * The text as read with only the changed bytes rewritten: a changed
 * value is replaced in place, so a comment after it stays, and the template's
 * `folders: []` takes its first entry. Null when that cannot be done safely —
 * no file, not valid UTF-8, or a result that does not read back (strictly, as
 * the loader reads) as exactly `map`.
 */
function surgicalMapText(r: MapSource, map: FolderMap): string | null {
  if (r === null || !r.utf8) return null
  const bom = r.text.startsWith('\uFEFF')
  const text = surgicalFolderMapText(bom ? r.text.slice(1) : r.text, map.folders.map(cleanEntry) as unknown as Record<string, unknown>[])
  if (text === null) return null
  const out = bom ? `\uFEFF${text}` : text
  const back = parseMapText(out)
  if (!('map' in back)) return null
  if (canonicalJson(back.map.folders.map(cleanEntry)) !== canonicalJson(map.folders.map(cleanEntry))) return null
  return out
}

/**
 * Write the folder map. Throws on I/O errors — only CLI writes call this.
 * Existing files are edited in place via {@link surgicalFolderMapText} so
 * comments, blank lines and untouched entries stay as written; when that is
 * not safe, the whole map is dumped.
 * `source` is the file as `map` was read from it: the new text is made from
 * that, and a file edited by hand since is not overwritten
 * ({@link FolderMapChanged}). Without it the file is read here.
 */
export function saveFolderMap(root: string, map: FolderMap, source?: MapSource): void {
  const file = folderMapPath(root)
  const now = readMapText(file)
  const current = now !== null && 'unreadable' in now ? null : now
  if (source === undefined) source = current
  else if (source?.text !== current?.text) throw new FolderMapChanged()
  const body = !existsSync(file)
    ? templateMapText(map) ?? yaml.dump({ version: 1, folders: map.folders.map(cleanEntry) }, { lineWidth: 120, noRefs: true })
    : surgicalMapText(source, map)
      ?? yaml.dump({ version: 1, folders: map.folders.map(cleanEntry) }, { lineWidth: 120, noRefs: true })
  atomicWrite(file, body, { mode: 0o600 })
}

/** folders.yaml was edited by hand between the read and the write of a change. */
class FolderMapChanged extends PlurError {
  constructor() { super('folder_map_changed', 'folders.yaml is being edited by something else; nothing was changed. Run the command again.') }
}

/**
 * Run one change of the map under the lock. The lock keeps PLUR's own writers
 * out, not an editor: when the file changed under the change, it starts over
 * from the new text.
 */
export function changeMap<T>(root: string, change: () => T): T {
  return withFolderMapLock(root, () => {
    for (let attempt = 1; ; attempt++) {
      try { return change() } catch (err) {
        if (!(err instanceof FolderMapChanged) || attempt === 3) throw err
      }
    }
  })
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
    let target = file
    try { if (lstatSync(file).isSymbolicLink()) target = realpathSync(file) } catch { /* the path itself */ }
    let bytes: Buffer
    try { bytes = readFileSync(target) } catch (err) {
      return { status: 'unreadable', file, problem: `cannot be read (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})` }
    }
    const text = bytes.toString('utf8')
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
  return withFolderMapLock(root, () => {
    const shown = plan()
    if (shown.status !== 'fixable') return strip(shown)
    if (opts.expect !== undefined && opts.expect !== shown.before) return { ...strip(shown), status: 'changed' }
    const p = planFolderMapRepair(shown.before!, { diff: false })
    if (p.status !== 'fixable') return strip(shown)
    // A repair backup never overwrites an earlier backup.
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

export function cleanEntry(e: FolderEntry): FolderEntry {
  const out: FolderEntry = { ...e }
  for (const k of ['plur', 'scope', 'lock_scope', 'trusted', 'literal'] as const) if (out[k] === undefined) delete out[k]
  return out
}

/**
 * Remove the grant for `folder` from the legacy `trust.yaml`, if it lists
 * one (the stored string, its plain spelling, or its canonical form). Without
 * this, a downgrade (an older CLI or MCP reading trust.yaml) or a re-import
 * after folders.yaml is deleted would bring a revoked grant back. Removal is
 * fail-safe. Returns whether an entry was removed. Throws on a write error so a revocation never silently half-applies.
 */
export function removeLegacyTrustEntry(root: string, folder: string, home: string = homedir()): boolean {
  return withFolderMapLock(root, () => removeLegacyTrustEntryUnlocked(root, folder, home))
}

/** `exact`: only the line with exactly this text. */
export function removeLegacyTrustEntryUnlocked(root: string, folder: string, home: string, exact = false): boolean {
  const file = legacyTrustPath(root)
  if (!existsSync(file)) return false
  const entries = readLegacyTrustEntries(root)
  const kept = entries.filter(t => exact ? t !== folder : !namesSameFolder(t, folder, home))
  if (kept.length === entries.length) return false
  atomicWrite(file, yaml.dump({ version: 1, trusted: kept }))
  return true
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
 * home rule as `isPlurConfigured` in packages/cli/src/lib/plur-configured.ts.
 * Stops at the repository root.
 */
export function findPlurMarker(cwd: string, home: string = homedir()): 'mcp-config' | 'plur-yaml' | null {
  return walkUpToCeiling(cwd, (dir, { atCeiling, isStart }) => {
    if (!atCeiling || isStart) {
      const found = markerIn(dir)
      if (found) return found
    }
    return undefined
  }, { canonicalize: true, ceiling: home, includeCeiling: true, stopAboveCeiling: false, stopAtGitRoot: true }) ?? null
}

/**
 * Team servers a folder sends nothing to on its own (`dial: always` does not
 * count for them; a call that names one of their scopes does).
 */
export interface WithheldServers { servers: 'all' | string[]; certain: boolean }

/** The servers withheld from a window with several folders: those any of them withholds. */
export function mergeWithheld(all: ReadonlyArray<WithheldServers | undefined>): WithheldServers | undefined {
  const some = all.filter((w): w is WithheldServers => w !== undefined)
  if (some.length === 0) return undefined
  const servers = some.some(w => w.servers === 'all') ? 'all' : [...new Set(some.flatMap(w => w.servers))]
  return { servers, certain: some.some(w => w.certain) }
}
