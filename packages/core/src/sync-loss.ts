/**
 * Removals a sync may not carry on by itself. A memory that is gone on one side
 * was forgotten, withdrawn or compacted, which is on record, or it was lost.
 * A few of the second kind pass; many are refused, counted over all syncs since
 * the last accepted removal: two at a time would empty a small store.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { atomicWrite } from './atomic-write.js'
import { computeContentHash } from './content-hash.js'
import { resolveDuplicateIds, type IdRename } from './engrams.js'

type Row = { id?: unknown; statement?: unknown; created_at?: unknown; status?: unknown; structured_data?: { _outbox?: unknown; _rescoped?: unknown } } | null

export const idOf = (r: unknown): string | undefined => {
  const id = (r as Row)?.id
  return typeof id === 'string' ? id : undefined
}

/** The duplicate-id rule of the loader, on raw rows: the first copy keeps the id, a different later one gets a fresh id. */
export function withUniqueIds(rows: unknown[]): { rows: unknown[]; renames: IdRename[] } {
  const { engrams, renames, exactDuplicates } = resolveDuplicateIds(rows.filter((r): r is { id: string } => idOf(r) !== undefined))
  if (renames.length === 0 && exactDuplicates === 0) return { rows, renames }
  return { rows: [...engrams, ...rows.filter(r => idOf(r) === undefined)], renames }
}

/** An emptied store gives out the day's ids again, so the same id can be another memory: other words, and made at another time. */
export function isOther(a: unknown, b: unknown): boolean {
  const [x, y] = [a, b] as Row[]
  return x?.statement !== y?.statement && String(x?.created_at ?? '') !== String(y?.created_at ?? '')
}

/** Set to 1 to let one sync take over a removal of many memories that nothing records. */
const ACCEPT_REMOVALS_ENV = 'PLUR_SYNC_ACCEPT_REMOVALS'

const ledger = (root: string): string => join(root, '.git', 'plur-sync-removals.json')
function earlierRemovals(root: string): string[] {
  try {
    const ids = JSON.parse(readFileSync(ledger(root), 'utf8')) as unknown
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : []
  } catch { return [] }
}

/**
 * More than a tenth of `size` memories (and more than two) gone, with no record: refused. `has`: is this id still, or again, there? Returns the few it lets go.
 * Written down before the push: a sync stopped right after it would otherwise not be counted. A removal that did not happen drops out through `has`.
 */
export function assertNoUnrecordedLoss(root: string, gone: readonly unknown[], size: number, has: (id: string) => boolean, what: string): unknown[] {
  if (process.env[ACCEPT_REMOVALS_ENV] === '1') { rmSync(ledger(root), { force: true }); return [] }
  const rows = gone.filter(r => (r as Row)?.status !== 'retired' && !(r as Row)?.structured_data?._outbox)
  const lost = rows.map(r => String(idOf(r)))
  if (lost.length === 0) return []
  const earlier = earlierRemovals(root).filter(id => !has(id) && !lost.includes(id))
  const all = [...earlier, ...lost]
  const of = size + earlier.length
  if (all.length <= Math.max(2, of / 10)) { atomicWrite(ledger(root), JSON.stringify(all), { mode: 0o600 }); return rows }
  throw new Error(
    `[plur] sync stopped: ${what} would remove ${all.length} of ${of} memories${earlier.length > 0 ? ` (${earlier.length} of them went in earlier syncs)` : ''}, and nothing records that they were forgotten. ` +
    `PLUR 0.22.0 to 0.24.1 could empty a store larger than 1 MB this way. Your memories here are as they were, and nothing was pushed.\n` +
    `The earlier versions are in the git history of the store and in its backups/ folder on each machine. ` +
    `If the removal is intended, run the sync once with ${ACCEPT_REMOVALS_ENV}=1.`,
  )
}

/** Retired by a move to another store, not by a forget. */
export function isMovedAway(row: unknown): boolean {
  const r = row as Row
  return r?.status === 'retired' && typeof (r.structured_data?._rescoped as { to_id?: unknown } | undefined)?.to_id === 'string'
}

/**
 * Is it on record that this machine removed the memory: forgotten and
 * compacted, or moved (delivered to a server)? An id can be given out again,
 * so the event has to be about the same memory.
 */
export function removedRows(root: string): (row: unknown) => 'forgotten' | 'moved' | null {
  type Removed = { content_hash?: string; created_at?: string; moved?: boolean; at: string }
  let byId: Map<string, Removed[]> | undefined
  const load = (): Map<string, Removed[]> => {
    const out = new Map<string, Removed[]>()
    const dir = join(root, 'history')
    for (const name of existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.jsonl')) : []) {
      for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
        const delivered = line.includes('"outbox_flush":true') && line.includes('"left"')
        if (!delivered && !line.includes('"store_compacted"')) continue
        try {
          if (delivered) {
            const e = JSON.parse(line) as { engram_id: string; timestamp: string; data: { left?: Removed } }
            if (e.data.left) out.set(e.engram_id, [...(out.get(e.engram_id) ?? []), { ...e.data.left, moved: true, at: e.timestamp }])
            continue
          }
          const { data, timestamp } = JSON.parse(line) as { timestamp: string; data: { engram_ids: string[]; removed?: Array<{ id: string } & Omit<Removed, 'at'>> } }
          const details = new Map((data.removed ?? []).map(r => [r.id, r] as const))
          for (const id of data.engram_ids) out.set(id, [...(out.get(id) ?? []), { content_hash: details.get(id)?.content_hash, created_at: details.get(id)?.created_at, moved: details.get(id)?.moved, at: timestamp }])
        } catch { /* a torn line */ }
      }
    }
    return out
  }
  return row => {
    const r = row as Row
    const found = ((byId ??= load()).get(String(r?.id)) ?? []).filter(c => {
      if (c.content_hash === undefined && c.created_at === undefined) return typeof r?.created_at !== 'string' || r.created_at <= c.at
      return (c.created_at !== undefined && c.created_at === r?.created_at) || (typeof r?.statement === 'string' && c.content_hash === computeContentHash(r.statement))
    })
    return found.length === 0 ? null : found.some(c => !c.moved) ? 'forgotten' : 'moved'
  }
}
