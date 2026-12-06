/**
 * The state of the files around a local store, and the clean-up of what
 * interrupted PLUR processes left there. One report for `plur doctor`,
 * `plur_doctor` and `plur_status`.
 *
 * Only names PLUR itself writes are looked at, only regular files, and a file
 * is removed only when the process that wrote it is known to be gone: its pid
 * is dead, or it can only be written while holding the store lock, which the
 * clean-up holds. Ages use the machine's clock.
 */
import * as fs from 'fs'
import { basename, dirname, join } from 'path'
import { BACKUP_DIR } from './backup.js'
import { readConfig, readConfigDocument, type ConfigIssue } from './config.js'
import { loadEngrams } from './engrams.js'
import { logger } from './logger.js'
import { ALL_MIGRATIONS, CURRENT_SCHEMA_VERSION, getSchemaVersion, otherLocalStores, recordedStoreVersion } from './migrations/runner.js'
import { withAsyncLock } from './store/async-lock.js'

const HOUR = 3_600_000
/** A copy a migration staged and left is kept this long. */
const STAGE_KEEP_MS = 24 * HOUR
/** A snapshot set aside because it failed its checksum is kept this long, as evidence. */
const SET_ASIDE_KEEP_MS = 30 * 24 * HOUR
/** Files of the PLUR home other than the store, each written under its own lock. */
const SIDE_FILES = ['outbox.yaml', 'episodes.yaml', 'tensions.yaml', 'candidates.yaml', 'config.yaml']

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'

export type LeftoverKind =
  /** A write that did not reach its rename. */
  | 'temp'
  /** A lock-takeover guard of PLUR 0.24 and older. */
  | 'guard'
  /** A migration's working copy of the store. */
  | 'stage'
  /** A snapshot that failed its checksum and was set aside. */
  | 'set-aside'

interface Leftover { path: string; kind: LeftoverKind; bytes: number; removable: boolean }

export interface LeftoverCount { count: number; bytes: number }

export interface SchemaHealth {
  ok: boolean
  version: number | null
  latest: number
  pending: number
  /**
   * Other local stores with pending migrations. A `readonly` one stays as it
   * is; a `waiting` one, in a project's git work tree, changes only with
   * `plur migrate` or a save. Both work as they are and leave `ok` true.
   */
  stores?: Array<{ path: string; scope: string; version: number; pending: number; readonly: boolean; waiting: boolean }>
  /** One line for a person, naming the command that fixes it. */
  detail: string
}

export interface StoreUpkeep {
  schema: SchemaHealth
  /** Files left by interrupted processes, by kind. A kind with none is absent. */
  leftovers: Partial<Record<LeftoverKind, LeftoverCount>>
  config: { readable: boolean; issues: ConfigIssue[] }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (err) { return (err as NodeJS.ErrnoException).code !== 'ESRCH' }
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function names(dir: string): string[] {
  try { return fs.readdirSync(dir) } catch { return [] }
}

/** What interrupted processes left around the store at `storePath`. `home`: it is the primary store of a PLUR home. */
function findLeftovers(storePath: string, home: boolean, now = Date.now()): Leftover[] {
  const dir = dirname(storePath)
  const store = escape(basename(storePath))
  const bases = [basename(storePath), ...(home ? SIDE_FILES : [])]
  const temp = new RegExp(`^(${[store, ...(home ? SIDE_FILES.map(escape) : [])].join('|')})\\.(?:(\\d+)\\.\\d+|${UUID})\\.tmp$`)
  const guard = new RegExp(`^${store}\\.lock\\.guard-[0-9a-f]{16}-\\d+$`)
  const stage = new RegExp(`^${store}\\.${UUID}\\.migration-stage(?:\\.\\d+\\.\\d+\\.tmp)?$`)
  const setAside = new RegExp(`^engrams-\\d{4}-\\d{2}-\\d{2}\\.yaml\\.unverified-${UUID}(?:\\.sha256)?$`)
  const found: Leftover[] = []
  const add = (path: string, kind: LeftoverKind, removable: (ageMs: number) => boolean): void => {
    try {
      const st = fs.lstatSync(path)
      if (st.isFile()) found.push({ path, kind, bytes: st.size, removable: removable(now - st.mtimeMs) })
    } catch { /* gone meanwhile */ }
  }
  for (const name of names(dir)) {
    if (!bases.some(b => name.startsWith(b))) continue
    const path = join(dir, name)
    const t = temp.exec(name)
    if (t) {
      const dead = t[2] !== undefined && !pidAlive(Number(t[2]))
      // Another host or container may share the home, and its pids mean nothing here. The store's own temp files are
      // written under the store lock, so holding it settles that; for the others, age does.
      add(path, 'temp', age => dead && (t[1] === basename(storePath) || age > HOUR))
    // The lock removes these itself, once it is held and their writers are gone.
    } else if (guard.test(name)) add(path, 'guard', () => true)
    else if (stage.test(name)) add(path, 'stage', age => age > STAGE_KEEP_MS)
  }
  if (home) {
    for (const name of names(join(dir, BACKUP_DIR))) {
      if (setAside.test(name)) add(join(dir, BACKUP_DIR, name), 'set-aside', age => age > SET_ASIDE_KEEP_MS)
    }
  }
  return found
}

/** Remove what is removable around one store. Takes the store lock only when there is something to remove. Never throws. */
export async function tidyStoreFiles(storePath: string, opts: { home?: boolean } = {}): Promise<number> {
  const home = opts.home === true
  if (!findLeftovers(storePath, home).some(l => l.removable)) return 0
  let removed = 0
  let bytes = 0
  try {
    await withAsyncLock(storePath, async () => {
      for (const l of findLeftovers(storePath, home)) {
        if (!l.removable || l.kind === 'guard') continue
        try { fs.unlinkSync(l.path); removed++; bytes += l.bytes } catch { /* gone, or not ours to remove */ }
      }
    })
  } catch (err) {
    logger.info(`[plur] files left by interrupted processes beside ${storePath} were not cleaned up: ${(err as Error).message}`)
  }
  if (removed > 0) logger.info(`[plur] removed ${removed} file(s) (${formatBytes(bytes)}) left beside ${storePath} by interrupted processes`)
  return removed
}

export function formatBytes(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`
}

/** Would the pending migrations change any row? A store this version created was never stamped, and has nothing to migrate. */
export function migrationsWouldChange(storePath: string, from: number): boolean {
  if (!fs.existsSync(storePath)) return false
  const rows = loadEngrams(storePath)
  let after = rows
  for (const m of ALL_MIGRATIONS.slice(from)) after = m.up(after)
  return JSON.stringify(after) !== JSON.stringify(rows)
}

function writable(path: string): boolean {
  try { fs.accessSync(path, fs.constants.W_OK); fs.accessSync(dirname(path), fs.constants.W_OK); return true } catch { return false }
}

function recorded(configPath: string): boolean {
  const d = readConfigDocument(configPath)
  return d.status === 'ok' && Object.hasOwn(d.doc, 'schema_version')
}

function schemaHealth(storePath: string, configPath: string): SchemaHealth {
  const latest = CURRENT_SCHEMA_VERSION
  try {
    const version = getSchemaVersion(configPath)
    let pending = latest - version
    if (version === 0 && !recorded(configPath) && !migrationsWouldChange(storePath, 0)) pending = 0
    const stores: NonNullable<SchemaHealth['stores']> = []
    for (const s of otherLocalStores(storePath, configPath)) {
      const at = recordedStoreVersion(configPath, s.path)
      if (at === latest || (at === undefined && !migrationsWouldChange(s.path, 0))) continue
      stores.push({ path: s.path, scope: s.scope, version: at ?? 0, pending: latest - (at ?? 0), readonly: s.readonly || !writable(s.path), waiting: s.committed })
    }
    const behind = stores.filter(s => !s.readonly && !s.waiting)
    const parts = [
      ...(pending > 0 ? [`schema ${version} of ${latest} — ${pending} migration(s) pending`] : []),
      ...behind.map(s => `store ${s.path}: schema ${s.version} of ${latest}`),
    ]
    const kept = stores.filter(s => s.readonly).map(s => ` Read-only, left at schema ${s.version}: ${s.path}.`).join('')
      + stores.filter(s => s.waiting && !s.readonly).map(s => ` Waiting, because it is in a project's git folder: ${s.path} (schema ${s.version}). It works as it is; to migrate it, run: plur migrate up.`).join('')
    return {
      ok: parts.length === 0, version, latest, pending, ...(stores.length > 0 ? { stores } : {}),
      detail: (parts.length === 0 ? 'up to date' : `${parts.join('; ')}. Run: plur migrate up`) + (kept && `${parts.length === 0 ? '.' : ''}${kept}`),
    }
  } catch {
    // Not the error's text: a parser quotes the lines it fails on.
    return { ok: false, version: null, latest, pending: 0, detail: 'the schema version cannot be checked: the store or config.yaml cannot be read' }
  }
}

/** The report. Reads only. */
export function inspectStoreUpkeep(storePath: string, configPath: string): StoreUpkeep {
  const leftovers: StoreUpkeep['leftovers'] = {}
  for (const l of findLeftovers(storePath, true)) {
    const c = leftovers[l.kind] ??= { count: 0, bytes: 0 }
    c.count++
    c.bytes += l.bytes
  }
  const { issues, status } = readConfig(configPath)
  return { schema: schemaHealth(storePath, configPath), leftovers, config: { readable: status !== 'unreadable', issues } }
}

const KIND_TEXT: Record<LeftoverKind, string> = {
  temp: 'unfinished write(s)',
  guard: 'lock guard file(s)',
  stage: 'working copies of an interrupted migration',
  'set-aside': 'backup(s) set aside because they failed their checksum',
}

/** One line about the leftover files, or null when there are none. */
export function describeLeftovers(u: Pick<StoreUpkeep, 'leftovers'>, root: string): string | null {
  const parts = (Object.keys(KIND_TEXT) as LeftoverKind[]).flatMap(k => {
    const c = u.leftovers[k]
    return c ? [`${c.count} ${KIND_TEXT[k]}, ${formatBytes(c.bytes)}`] : []
  })
  if (parts.length === 0) return null
  return `Interrupted processes left files in ${root}: ${parts.join('; ')}. They can hold memories, forgotten ones too. `
    + 'PLUR removes each one when it next opens the store after the process that wrote it is gone '
    + '(a checksum failure is kept 30 days). One that stays can be deleted by hand while no PLUR process runs.'
}
