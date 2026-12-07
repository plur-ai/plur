/**
 * What moves to a team scope have sent and not heard back about, per source
 * memory. Written before the first request, so a lost answer, or a process that
 * ends in between, is settled by running the move again or by withdrawing the
 * memory. A file of its own: a move that fails leaves engrams.yaml untouched.
 * Git ignores it with outbox.yaml: it is this machine's. Ids, keys and hashes only.
 */
import * as fs from 'fs'
import { join } from 'path'
import { atomicWrite } from './atomic-write.js'
import { withLock } from './file-lock.js'
import { logger } from './logger.js'
import type { Engram } from './schemas/engram.js'
import { staysHere } from './may-leave.js'
import { addRemoval } from './outbox-write.js'
import { pidAlive } from './plur/helpers.js'

/** One send of a move. */
export interface MoveSend {
  url: string
  scope: string
  key: string
  /** Hash of the statement, and of everything that was sent. */
  text: string
  content: string
  /** The source's scope then. */
  from: string
  /** The caller chose to send it although it is marked private. */
  opted?: true
  /** The original stays here by choice. */
  keep?: true
  at?: string
  /** The process moving it now; absent once its answer was lost. */
  pid?: number
}
export type Moves = Record<string, MoveSend[]>

const fileIn = (root: string): string => join(root, 'outbox.yaml.moves')

/** The record as it is on disk. Throws when there is one and it is not readable: that is not an empty one. */
function loadMoves(root: string): Moves {
  let text: string
  try { text = fs.readFileSync(fileIn(root), 'utf8') } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error(`${fileIn(root)} cannot be read (${(err as Error).message})`)
  }
  try {
    const moves = JSON.parse(text)
    if (moves && typeof moves === 'object' && !Array.isArray(moves)
      && Object.values(moves).every(m => Array.isArray(m) && m.every(x => typeof x?.key === 'string' && typeof x.url === 'string' && typeof x.scope === 'string'))) return moves as Moves
  } catch { /* said below */ }
  throw new Error(`${fileIn(root)} cannot be read (it is damaged); repair it, or move it away to start a new one`)
}

/** For looking only: empty when it is not readable, with a warning. */
export function readMoves(root: string): Moves {
  try { return loadMoves(root) } catch (err) {
    logger.warning(`[plur] ${(err as Error).message}; until then, copies that interrupted moves left on a team server are not tracked`)
    return {}
  }
}

/** Is this send still on record? Yes when that is not known. */
export function holdsMove(root: string, id: string, key: string): boolean {
  try { return (loadMoves(root)[id] ?? []).some(m => m.key === key) } catch { return true }
}

/** Change the record under its lock. An empty one leaves no file. */
export function editMoves(root: string, edit: (moves: Moves) => void): void {
  const file = fileIn(root)
  withLock(file, () => {
    const moves = loadMoves(root)
    edit(moves)
    for (const id of Object.keys(moves)) if (moves[id].length === 0) delete moves[id]
    if (Object.keys(moves).length > 0) atomicWrite(file, JSON.stringify(moves), { mode: 0o600 })
    else fs.rmSync(file, { force: true })
  })
}

/** After a request: if the record is not writable it stays as it is, which only means one more look. */
function tryEdit(root: string, edit: (moves: Moves) => void): void {
  try { editMoves(root, edit) } catch (err) {
    logger.warning(`[plur] ${fileIn(root)} could not be updated: ${(err as Error).message}`)
  }
}

export const forgetMove = (root: string, id: string, keys: string[]): void =>
  tryEdit(root, m => { m[id] = (m[id] ?? []).filter(x => !keys.includes(x.key)) })

/** Nobody is moving it any more, and the outcome is not known. */
export const endMove = (root: string, id: string, key: string): void =>
  tryEdit(root, m => { for (const x of m[id] ?? []) if (x.key === key) delete x.pid })

/** Is this send no longer wanted: the source forgotten, moved elsewhere, private or for named readers? */
function unwanted(row: Engram, m: MoveSend): boolean {
  const done = (row as { structured_data?: { _rescoped?: { to_scope?: string } } }).structured_data?._rescoped
  if (row.status === 'retired') return done?.to_scope !== m.scope
  const stays = staysHere(row)
  return row.scope !== m.from || (stays !== null && !(m.opted && stays.why === 'private'))
}

/** Queue the removal of what these sends may have left on a server. Mutates `row`. */
export function removeSent(row: Engram, sends: MoveSend[], at: string): void {
  const sd = { ...(row as { structured_data?: Record<string, unknown> }).structured_data }
  for (const m of sends) addRemoval(sd, { url: m.url, scope: m.scope, ids: [], keys: [{ key: m.key, text: m.text }] }, at)
  if (Object.keys(sd).length > 0) (row as { structured_data?: unknown }).structured_data = sd
}

/**
 * Rows about to be written: the sends of withdrawn moves become removals on
 * them. Returns what to take out of the record once the rows are written.
 */
export function withdrawMoves(moves: Moves, rows: readonly Engram[], at: string): Array<{ id: string; keys: string[] }> {
  return rows.flatMap(row => {
    const gone = (moves[row.id] ?? []).filter(m => unwanted(row, m))
    if (gone.length === 0) return []
    removeSent(row, gone, at)
    return [{ id: row.id, keys: gone.map(m => m.key) }]
  })
}

/** Does any of these rows have a withdrawn move? */
export const hasWithdrawnMove = (moves: Moves, rows: readonly Engram[]): boolean =>
  Object.keys(moves).length > 0 && rows.some(r => (moves[r.id] ?? []).some(m => unwanted(r, m)))

/** A running move touches the record before each request, so one older than this belongs to no running move, whatever its process id says. */
const RUNNING_MAX_AGE_MS = 10 * 60_000

/** Say that the move behind the record is still running. */
export function touchMoves(root: string): void {
  const now = new Date()
  try { fs.utimesSync(fileIn(root), now, now) } catch { /* no record, or not ours to touch */ }
}

/** Moves nobody is running any more: a copy may be at the target. `row` is the source, absent when it is gone from this machine. */
export function interruptedMoves(root: string, rows: readonly Engram[]): Array<{ id: string; row?: Engram; send: MoveSend }> {
  const moves = readMoves(root)
  if (Object.keys(moves).length === 0) return []
  let age = 0
  try { age = Date.now() - fs.statSync(fileIn(root)).mtimeMs } catch { return [] }
  const byId = new Map(rows.map(r => [r.id, r]))
  return Object.entries(moves).flatMap(([id, sends]) => {
    const row = byId.get(id)
    if (row?.status === 'retired') return []
    return sends.filter(m => !(row && unwanted(row, m)) && !(m.pid !== undefined && age < RUNNING_MAX_AGE_MS && pidAlive(m.pid)))
      .map(send => ({ id, ...(row ? { row } : {}), send }))
  })
}
