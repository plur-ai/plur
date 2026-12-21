/**
 * `tensions.yaml` (and the `candidates.yaml` of old versions) keeps the words
 * of the two memories a contradiction is about. Once a memory is retired,
 * replaced or removed, its words and the reason are taken out of there; the
 * ids, the status and the resolution stay.
 */
import { makeStoreDir } from './store-access.js'
import { existsSync, mkdirSync, readFileSync, statSync } from 'fs'
import yaml from 'js-yaml'
import { dirname, join } from 'path'
import { atomicWrite } from './atomic-write.js'
import { engramStoreEntries, loadEngrams, namespaceEngramId, parseRecordArrayFile } from './engrams.js'
import { withLock } from './file-lock.js'
import { logger } from './logger.js'
import { otherLocalStores } from './migrations/local-stores.js'
import { loadPrimaryRows } from './outbox-store.js'
import { storeFileMode } from './store-access.js'
import { FORGOTTEN_TEXT } from './withheld-text.js'

export { FORGOTTEN_TEXT }

const FILES = ['tensions.yaml', 'candidates.yaml'] as const
/** An id this store gives out: no store prefix, not from a pack. */
const OWN_ID = /^(?:ENG|ABS|META)-\d{4}-(?!.*-pack-)/

type Row = { id?: unknown; status?: unknown; relations?: { superseded_by?: unknown } | null }
const isOver = (r: Row) => r.status === 'retired' || (Array.isArray(r.relations?.superseded_by) && r.relations.superseded_by.length > 0)

function withoutQuotes(record: unknown, gone: (id: string) => boolean): unknown {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return record
  const out = { ...record } as Record<string, unknown>
  let dropped = false
  for (const side of ['a', 'b']) {
    const id = out[`engram_${side}`] ?? out[`id_${side}`]
    if (typeof id !== 'string' || !gone(id)) continue
    dropped = true
    if (`statement_${side}` in out) out[`statement_${side}`] = FORGOTTEN_TEXT
  }
  // The reason can quote either side.
  if (dropped && 'reason' in out) out.reason = FORGOTTEN_TEXT
  return out
}

/** Caller holds the lock of `path`. */
function cleanFile(path: string, gone: () => (id: string) => boolean): void {
  if (!existsSync(path)) return
  const { valid: records } = parseRecordArrayFile<{ record: unknown }>(path, record => ({ record }))
  if (records.length === 0) return
  const isGone = gone()
  const next = records.map(r => withoutQuotes(r.record, isGone))
  if (JSON.stringify(next) === JSON.stringify(records.map(r => r.record))) return
  atomicWrite(path, yaml.dump(next, { lineWidth: 120, noRefs: true }), { mode: storeFileMode(join(dirname(path), 'engrams.yaml')) })
}

/** Which ids are over, read from the store files. An unreadable store says nothing about its ids. */
function goneInStores(root: string): (id: string) => boolean {
  const engrams = join(root, 'engrams.yaml')
  if (!existsSync(engrams)) return () => false
  const live = new Set<string>()
  const over = new Set<string>()
  const add = (rows: readonly unknown[], name = (id: string) => id) => {
    for (const r of rows as Array<Row | null>) if (typeof r?.id === 'string') (isOver(r) ? over : live).add(name(r.id))
  }
  // The raw entries too: a row this version cannot read is still there.
  const bytes = readFileSync(engrams)
  add(engramStoreEntries(engrams, bytes.toString('utf8'), bytes.length))
  add(loadPrimaryRows(engrams).filter(r => !over.has(r.id)))
  // A queued save that was delivered lives on under the server's id.
  try { for (const id of Object.keys(JSON.parse(readFileSync(join(root, 'cache', 'outbox-id-map.json'), 'utf8')) as object)) live.add(id) } catch { /* none */ }
  const here = new Set([...live, ...over])
  try {
    for (const s of otherLocalStores(engrams, join(root, 'config.yaml'))) {
      try { add(loadEngrams(s.path), id => namespaceEngramId(id, s.scope)) } catch { /* says nothing */ }
    }
  } catch { /* says nothing */ }
  return id => !live.has(id) && (over.has(id) || (OWN_ID.test(id) && !here.has(id)))
}

/** {@link dropForgottenQuotes} for a caller that holds the locks of both files. */
export function dropForgottenQuotesLocked(root: string): void {
  let gone: ((id: string) => boolean) | undefined
  for (const file of FILES) cleanFile(join(root, file), () => gone ??= goneInStores(root))
}

/**
 * Take the quotes of `ids` out of the files; without `ids`, the quotes of every
 * memory the store files show as retired, replaced or removed. A failed read
 * or write of a file is an error for the caller to report.
 */
export function dropForgottenQuotes(root: string, ids?: ReadonlySet<string>): void {
  for (const file of FILES) {
    const path = join(root, file)
    if (!existsSync(path)) continue
    // The stores are read under the lock: a memory is saved before its contradiction is recorded.
    withLock(path, () => cleanFile(path, () => ids ? id => ids.has(id) : goneInStores(root)))
  }
}

const stampOf = (root: string) => FILES.map(f => {
  try { const s = statSync(join(root, f)); return `${s.mtimeMs}:${s.size}` } catch { return '-' }
}).join(' ')

/** {@link dropForgottenQuotes} over the whole store, once for each state of the files. For opening a store: logs, does not throw. */
export function dropOldQuotesOnce(root: string): void {
  if (!FILES.some(f => existsSync(join(root, f)))) return
  const mark = join(root, 'cache', 'quotes-checked')
  try {
    try { if (readFileSync(mark, 'utf8') === stampOf(root)) return } catch { /* not checked yet */ }
    dropForgottenQuotes(root)
    makeStoreDir(dirname(mark))
    atomicWrite(mark, stampOf(root), { mode: 0o600 })
  } catch (err) {
    logger.warning(`[plur] the contradiction records in ${root} may still quote forgotten memories: ${(err as Error).message}`)
  }
}
