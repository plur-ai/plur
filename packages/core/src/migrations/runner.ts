import { dropForgottenQuotes } from '../forgotten-quotes.js'
import * as fs from 'fs'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'path'
import { loadEngrams, saveEngrams, engramStoreEntries } from '../engrams.js'
import { BACKUP_DIR, recordLastWritten } from '../backup.js'
import { withLock } from '../file-lock.js'
import { withAsyncLock } from '../store/async-lock.js'
import { rewriteQueuedRows } from '../outbox-store.js'
import { atomicWrite, fsyncDir } from '../atomic-write.js'
import { storeFileMode } from '../sync.js'
import { ConfigUnreadableError, readConfig, readConfigDocument, updateConfigFile } from '../config.js'
import { recordStoreSync, storeRecordMap } from '../history.js'
import { findGitRoot, within } from '../git-probe.js'
import { logger } from '../logger.js'
import type { Migration } from './types.js'
import type { Engram } from '../schemas/engram.js'

// Import all migrations in order
import { migration as m001 } from './20260406-001-add-commitment.js'
import { migration as m002 } from './20260406-002-add-content-hash.js'
import { migration as m003 } from './20260406-003-populate-memory-class.js'
import { migration as m004 } from './20260406-004-populate-cognitive-level.js'
import { migration as m005 } from './20260406-005-add-version-field.js'
import { migration as m006 } from './20260813-006-recompute-content-hashes.js'
import { migration as m007 } from './20261206-007-recompute-content-hashes-v3.js'

/** All registered migrations, ordered by ID. */
export const ALL_MIGRATIONS: Migration[] = [m001, m002, m003, m004, m005, m006, m007]

/** Current schema version after all migrations have run. */
export const CURRENT_SCHEMA_VERSION = ALL_MIGRATIONS.length

export interface MigrationResult {
  applied: string[]
  schema_version: number
  backup_path: string | null
  /** The other local stores config.yaml names, one entry each that was changed, or could not be. */
  stores: StoreMigration[]
}

/** What happened to one local store besides the primary one. */
export interface StoreMigration {
  path: string
  scope: string
  /** `readonly`: config.yaml or the file system says so; it is left as it is. `failed`: left as it was, see `error`. */
  status: 'migrated' | 'readonly' | 'failed'
  applied: string[]
  error?: string
}

/** One store file and the place its schema version is recorded. */
interface Target {
  engrams: string
  config: string
  /** Key in `schema_versions`; absent for the primary store, which uses `schema_version`. */
  key?: string
  /** Where the backup of schema version `v` goes. */
  backup: (v: number) => string
}

const primaryTarget = (engrams: string, config: string): Target => ({ engrams, config, backup: v => `${engrams}.bak.${v}` })

const realOr = (path: string): string => { try { return fs.realpathSync(path) } catch { return resolve(path) } }

/** `path`: the real file. `lock`: the spelling in config.yaml, which the engine locks. */
export interface LocalStore {
  path: string
  lock: string
  scope: string
  readonly: boolean
  /** In a git work tree other than the PLUR home: a project's file, which only `plur migrate` or a save rewrites. */
  committed: boolean
}

/**
 * The local stores config.yaml names besides the primary one: files that
 * exist, each once. A remote store has no file here and is not migrated.
 */
export function otherLocalStores(engramsPath: string, configPath: string): LocalStore[] {
  const seen = new Set([realOr(engramsPath)])
  const home = realOr(dirname(configPath))
  const out: LocalStore[] = []
  for (const s of readConfig(configPath).config.stores ?? []) {
    if (!s.path || s.url || !fs.existsSync(s.path)) continue
    const path = realOr(s.path)
    if (seen.has(path)) continue
    seen.add(path)
    out.push({ path, lock: s.path, scope: s.scope, readonly: s.readonly === true, committed: !within(home, path) && findGitRoot(dirname(path)) !== null })
  }
  return out
}

/** Its backup goes to the PLUR home: beside the store it would sit in somebody's project, ready to be committed. */
function otherTarget(store: LocalStore, configPath: string): Target {
  const dir = join(dirname(resolve(configPath)), BACKUP_DIR, 'migrations', createHash('sha256').update(store.path).digest('hex').slice(0, 16))
  return { engrams: store.path, config: configPath, key: store.path, backup: v => join(dir, `${basename(store.path)}.bak.${v}`) }
}

/** The schema version recorded for a store other than the primary one; undefined when none is. */
export function recordedStoreVersion(configPath: string, storePath: string): number | undefined {
  const d = readConfigDocument(configPath)
  if (d.status !== 'ok') return undefined
  const map = d.doc.schema_versions
  if (map === null || typeof map !== 'object' || !Object.hasOwn(map, storePath)) return undefined
  const version = (map as Record<string, unknown>)[storePath]
  assertVersion(version)
  return version
}

function readVersion(t: Target): number {
  // Reads the scalar too, so an unreadable config stops every store.
  const primary = getSchemaVersion(t.config)
  return t.key === undefined ? primary : recordedStoreVersion(t.config, t.key) ?? 0
}

function stampVersion(t: Target, version: number): void {
  if (t.key === undefined) return setSchemaVersion(t.config, version)
  assertVersion(version)
  updateConfigFile(t.config, doc => {
    const map = doc.schema_versions
    doc.schema_versions = { ...(map !== null && typeof map === 'object' && !Array.isArray(map) ? map : {}), [t.key!]: version }
  })
}

/**
 * Read schema_version from config.yaml, through the reader every config load
 * uses. Defaults to 0 if not present.
 */
export function getSchemaVersion(configPath: string): number {
  const d = readConfigDocument(configPath)
  if (d.status === 'missing') return 0
  // A scalar or a list is not a config. (An empty or comment-only file is an
  // empty mapping, as loadConfig treats it.)
  if (d.status === 'unreadable') {
    throw new Error(d.cause === 'shape' ? 'Cannot read migration schema version: config must be a mapping' : 'Cannot read or parse migration configuration')
  }
  const version = Object.hasOwn(d.doc, 'schema_version') ? d.doc.schema_version : 0
  assertVersion(version)
  return version
}

function assertVersion(version: unknown): asserts version is number {
  if (typeof version === 'number' && Number.isInteger(version) && version > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `Schema version ${version} was written by a newer PLUR than this one, which supports up to ${CURRENT_SCHEMA_VERSION}. `
      + 'Upgrade PLUR before migrating or rolling back this store.',
    )
  }
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
    throw new Error(`Invalid schema version: expected a non-negative integer from 0 to ${CURRENT_SCHEMA_VERSION}`)
  }
}

/**
 * Write schema_version to config.yaml, preserving other fields, through the one config writer: under the config
 * lock (else a stale concurrent write erases it and migrations re-apply), atomic and fsynced. Only a missing
 * file means "start empty"; a config that cannot be read throws rather than drop every other key.
 */
export function setSchemaVersion(configPath: string, version: number): void {
  assertVersion(version)
  try {
    updateConfigFile(configPath, (configData) => { configData.schema_version = version })
  } catch (err) {
    if (err instanceof ConfigUnreadableError) throw new Error('Cannot read or parse migration configuration')
    throw err
  }
}

/** Create a backup of the store before migration. Returns backup path. */
function createBackup(t: Target, version: number): string | null {
  const engramsPath = t.engrams
  if (!fs.existsSync(engramsPath)) return null
  const backupPath = t.backup(version)
  // Do not clobber an existing backup for this version. It is from an earlier,
  // better state; overwriting it before the live store is validated could
  // replace a known-good backup with a corrupt copy.
  if (fs.existsSync(backupPath)) return backupPath
  // Same mode as the corpus (copyFileSync kept it): a backup is the corpus.
  atomicWrite(backupPath, fs.readFileSync(engramsPath), { mode: storeFileMode(engramsPath) })
  return backupPath
}

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
function corpusHash(file: string): string | null {
  try { return digest(fs.readFileSync(file)) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** One spelling for one config file: relative, through a symlink, or with a trailing slash in the folder. */
function realConfigPath(configPath: string): string {
  const dir = dirname(resolve(configPath))
  try { return join(fs.realpathSync(dir), basename(configPath)) } catch { return join(dir, basename(configPath)) }
}

/** Resolve an interrupted two-file commit without replaying transformations
 * or restoring stale bytes. Unrelated intervening edits require reconciliation.
 * Caller holds the corpus lock. */
function recoverMigration(t: Target): void {
  const { engrams: engramsPath, config: configPath } = t
  const journalPath = `${engramsPath}.migration.json`
  let text: string
  try { text = fs.readFileSync(journalPath, 'utf8') } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  const journal = JSON.parse(text)
  if (!journal || typeof journal.config !== 'string' || realConfigPath(journal.config) !== realConfigPath(configPath) || typeof journal.after !== 'string' ||
      !(journal.before === null || typeof journal.before === 'string')) throw new Error('Invalid migration recovery journal')
  assertVersion(journal.version)
  const current = corpusHash(engramsPath)
  if (current === journal.after) stampVersion(t, journal.version)
  else if (current !== journal.before) {
    throw new Error(
      `An interrupted migration to schema version ${journal.version} was followed by other writes, so it cannot be completed automatically. `
      + `The corpus has been left as it is. To reconcile: check whether ${engramsPath} is already in the version ${journal.version} shape. `
      + `If it is, set schema_version: ${journal.version} in ${configPath}; if it is not, leave schema_version as it is. `
      + `Then delete the journal ${journalPath} and run the migration again.`,
    )
  }
  fs.unlinkSync(journalPath)
  fsyncDir(join(engramsPath, '..'))
}

/*
 * There is deliberately no "restore from backup" on failure. `up()`/`down()` run
 * on an in-memory copy and nothing is written until every one has succeeded, so
 * when one throws the live engrams.yaml is still exactly what it was. The backup
 * is never refreshed (the no-clobber rule above keeps the FIRST copy taken for a
 * version), so copying it back could replace the live store with an older one.
 * The backup stays on disk for manual recovery; the failure path writes nothing.
 */

/** Stage/validate exact bytes, persist intent, replace corpus, stamp config.
 * A retry can finish stamping after a crash at any commit boundary.
 *
 * A stamp that THROWS (config lock held by another process, EACCES, a full
 * disk) puts the corpus back, so both files are left as they were, like every
 * other failure of a run. Only a crash between the two writes splits them, and
 * the journal recovers that. */
function commitMigration(
  t: Target,
  engrams: ReturnType<typeof loadEngrams>,
  fromVersion: number,
  version: number,
): void {
  const { engrams: engramsPath, config: configPath } = t
  const staged = `${engramsPath}.${randomUUID()}.migration-stage`
  let bytes: Buffer
  try {
    if (fs.existsSync(engramsPath)) {
      atomicWrite(staged, fs.readFileSync(engramsPath), { mode: storeFileMode(engramsPath) })
      loadEngrams(staged) // retain quarantined rows through the serializer
    }
    saveEngrams(staged, engrams, { allowShrink: true })
    bytes = fs.readFileSync(staged)
  } finally {
    try { fs.unlinkSync(staged) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
  }
  const before = fs.existsSync(engramsPath) ? fs.readFileSync(engramsPath) : null
  const journalPath = `${engramsPath}.migration.json`
  atomicWrite(journalPath, JSON.stringify({ config: resolve(configPath), before: before === null ? null : digest(before), after: digest(bytes), version }))
  atomicWrite(engramsPath, bytes)
  // A migration is a PLUR write: keep the backup gate's baseline in step.
  // The staged save above recorded the staging file's name.
  recordLastWritten(engramsPath, countEntries(engramsPath, bytes))
  try {
    stampVersion(t, version)
  } catch (stampErr) {
    try {
      if (before === null) fs.rmSync(engramsPath, { force: true })
      else {
        atomicWrite(engramsPath, before)
        // The restore is a PLUR write too: keep the backup gate's baseline in step.
        recordLastWritten(engramsPath, countEntries(engramsPath, before))
      }
    } catch (restoreErr) {
      // The journal stays: the next run finds the migrated corpus and finishes the stamp.
      throw new Error(
        `Recording schema_version ${version} in ${configPath} failed (${stampErr}), and restoring ` +
        `engrams.yaml afterwards failed too (${restoreErr}). engrams.yaml is at schema ${version} but ` +
        `config.yaml says ${fromVersion}: set schema_version: ${version} in ${configPath} by hand, or ` +
        `restore ${engramsPath} from its .bak.${fromVersion}.`,
      )
    }
    fs.unlinkSync(journalPath)
    fsyncDir(join(engramsPath, '..'))
    throw new Error(
      `Recording schema_version ${version} in ${configPath} failed: ${stampErr}. ` +
      `engrams.yaml was restored to its previous contents; nothing changed (still schema ${fromVersion}).`,
    )
  }
  fs.unlinkSync(journalPath)
  fsyncDir(join(engramsPath, '..'))
}

function countEntries(engramsPath: string, bytes: Buffer): number {
  try {
    return engramStoreEntries(engramsPath, bytes.toString('utf8'), bytes.length).length
  } catch {
    return 0
  }
}

/**
 * Bring one store from its recorded version to `to`, up or down. Caller holds
 * its corpus lock across the version read, the backup, the rewrite and the
 * stamp, so concurrent runs cannot leave a version that mismatches the contents.
 * LOCK ORDER is corpus -> queue and corpus -> config (both nest here); nothing takes them the other way round
 * (`addStore` takes them one after the other, never nested), and new code must keep that order.
 */
function migrateStore(t: Target, to: (current: number) => number, dryRun = false): Omit<MigrationResult, 'stores'> {
  if (dryRun && fs.existsSync(`${t.engrams}.migration.json`)) throw new Error('Interrupted migration needs recovery before a dry run')
  if (!dryRun) recoverMigration(t)
  const from = readVersion(t)
  const target = to(from)
  const up = target > from
  const steps = up ? ALL_MIGRATIONS.slice(from, target) : ALL_MIGRATIONS.slice(target, from).reverse()
  if (steps.length === 0) return { applied: [], schema_version: from, backup_path: null }

  const loaded = loadEngrams(t.engrams)
  const before = JSON.stringify(loaded)
  const run = (rows: Engram[]): Engram[] => {
    for (const m of steps) {
      try {
        rows = up ? m.up(rows) : m.down(rows)
      } catch (err) {
        logger.error(up ? `Migration ${m.id} failed: ${err}` : `Rollback of ${m.id} failed: ${err}`)
        // Nothing has been written yet: the live file is untouched. Do NOT copy
        // the (possibly older) backup over it; see the note above commitMigration.
        throw new Error(`${up ? `Migration ${m.id}` : `Rollback of ${m.id}`} failed: ${err}. engrams.yaml was not modified.`)
      }
    }
    return rows
  }
  for (const m of steps) logger.info(up ? `Running migration: ${m.id} — ${m.description}` : `Rolling back migration: ${m.id}`)
  let rows: Engram[]
  try { rows = run(loaded) } catch (err) {
    if (!dryRun) createBackup(t, from)
    throw err
  }
  const applied = steps.map(m => m.id)
  if (dryRun) return { applied, schema_version: target, backup_path: null }
  // Nothing to change (a store this version created, or one another machine
  // already migrated): the file, which may be shared through git, keeps its bytes.
  const changed = JSON.stringify(rows) !== before
  const backupPath = changed ? createBackup(t, from) : null

  const commit = (): void => {
    if (!changed) stampVersion(t, target)
    // Migrations rewrite the corpus by design, and may drop records: the shrink guard does not apply.
    else commitMigration(t, rows, from, target)
  }
  // The queued team writes go with the primary store: first the queue, then
  // the corpus and its version. Interrupted in between, the next run repeats
  // the steps; they leave a row alone that already has their shape.
  if (t.key !== undefined) commit()
  else {
    const root = dirname(t.engrams)
    const records = basename(t.engrams) === 'engrams.yaml' && fs.existsSync(join(root, 'history')) ? storeRecordMap(t.engrams) : null
    rewriteQueuedRows(t.engrams, t.backup(from).slice(t.engrams.length), run, commit)
    // A filled-in commitment is part of what a checkpoint attests: say PLUR did it.
    recordStoreSync(root, records, 'schema migration')
  }
  return { applied, schema_version: target, backup_path: backupPath }
}

const UNWRITABLE = new Set(['EACCES', 'EPERM', 'EROFS'])

function failedStore(s: LocalStore, err: unknown): StoreMigration {
  const readonly = UNWRITABLE.has((err as NodeJS.ErrnoException)?.code ?? '')
  logger.warning(`[plur] the store ${s.path} ("${s.scope}") was not migrated: ${(err as Error).message}`)
  return { path: s.path, scope: s.scope, status: readonly ? 'readonly' : 'failed', applied: [], error: (err as Error).message }
}

const pendingOf = (s: LocalStore, configPath: string): number => CURRENT_SCHEMA_VERSION - (recordedStoreVersion(configPath, s.path) ?? 0)

/**
 * Run pending migrations on engrams.yaml, this machine's queued team writes
 * (outbox.yaml), and every other local store config.yaml names.
 * - Each store: under its lock, backup first, all steps or nothing.
 * - The primary store failing throws, and no other store is tried.
 * - Another store failing, or being read-only, is reported in `stores` and left as it was.
 */
export function runMigrations(
  engramsPath: string,
  configPath: string,
  options?: { dryRun?: boolean },
): MigrationResult {
  const latest = () => CURRENT_SCHEMA_VERSION
  const t = primaryTarget(engramsPath, configPath)
  const primary = withLock(engramsPath, () => migrateStore(t, latest, options?.dryRun))
  if (!options?.dryRun && basename(engramsPath) === 'engrams.yaml') {
    try { dropForgottenQuotes(dirname(engramsPath)) } catch (err) {
      logger.warning(`[plur] the contradiction records beside ${engramsPath} may still quote forgotten memories: ${(err as Error).message}`)
    }
  }
  const stores: StoreMigration[] = []
  for (const s of otherLocalStores(engramsPath, configPath)) {
    try {
      if (pendingOf(s, configPath) === 0) continue
      if (s.readonly) { stores.push({ path: s.path, scope: s.scope, status: 'readonly', applied: [] }); continue }
      const { applied } = withLock(s.lock, () => migrateStore(otherTarget(s, configPath), latest, options?.dryRun))
      if (applied.length > 0) stores.push({ path: s.path, scope: s.scope, status: 'migrated', applied })
    } catch (err) { stores.push(failedStore(s, err)) }
  }
  return { ...primary, stores }
}

/**
 * {@link runMigrations} for a process that serves requests and migrates by
 * itself: waiting for a lock does not block it, and a project's store in a git
 * work tree is left for `plur migrate`.
 */
export async function runMigrationsAsync(engramsPath: string, configPath: string): Promise<MigrationResult> {
  const latest = () => CURRENT_SCHEMA_VERSION
  const t = primaryTarget(engramsPath, configPath)
  let primary: Omit<MigrationResult, 'stores'> = { applied: [], schema_version: getSchemaVersion(configPath), backup_path: null }
  // Up to date and no interrupted run: no lock, no write.
  if (primary.schema_version < CURRENT_SCHEMA_VERSION || fs.existsSync(`${engramsPath}.migration.json`)) {
    primary = await withAsyncLock(engramsPath, async () => migrateStore(t, latest))
  }
  const stores: StoreMigration[] = []
  for (const s of otherLocalStores(engramsPath, configPath)) {
    try {
      if (s.committed || pendingOf(s, configPath) === 0) continue
      if (s.readonly) { stores.push({ path: s.path, scope: s.scope, status: 'readonly', applied: [] }); continue }
      const { applied } = await withAsyncLock(s.lock, async () => migrateStore(otherTarget(s, configPath), latest))
      if (applied.length > 0) stores.push({ path: s.path, scope: s.scope, status: 'migrated', applied })
    } catch (err) { stores.push(failedStore(s, err)) }
  }
  return { ...primary, stores }
}

/**
 * Roll back migrations to a target version.
 * Applies down() for each migration in reverse from current to target, on
 * the primary store and then on every other local store recorded above it.
 */
export function rollbackMigrations(
  engramsPath: string,
  configPath: string,
  targetVersion: number,
): MigrationResult {
  if (targetVersion < 0) {
    throw new Error('Target version cannot be negative')
  }
  assertVersion(targetVersion)
  const down = (current: number) => Math.min(current, targetVersion)
  const primary = withLock(engramsPath, () => migrateStore(primaryTarget(engramsPath, configPath), down))
  const stores: StoreMigration[] = []
  for (const s of otherLocalStores(engramsPath, configPath)) {
    try {
      if (s.readonly || (recordedStoreVersion(configPath, s.path) ?? 0) <= targetVersion) continue
      const { applied } = withLock(s.lock, () => migrateStore(otherTarget(s, configPath), down))
      stores.push({ path: s.path, scope: s.scope, status: 'migrated', applied })
    } catch (err) { stores.push(failedStore(s, err)) }
  }
  return { ...primary, stores }
}
