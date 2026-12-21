import * as fs from 'fs'
import { RESERVED_STRUCTURED_DATA_KEYS } from '../enrich.js'
import { logger } from '../logger.js'
import type { Engram } from '../schemas/engram.js'
import { detectPromptInjection, scanRecord, truncateToScanLimit } from '../secrets.js'
import { sanitizePackEngrams } from './privacy.js'

/**
 * What every read path applies to a pack's rows, whether the pack was
 * installed or dropped into the packs folder (by hand, by a sync). The install
 * scan covers the first kind only, so the rules live here too:
 *  - a line break that would start a forged memory entry is defused in every
 *    text, not only the statement;
 *  - a field beside the statement that carries instruction-override text is
 *    left out, unless the pack was installed with that text allowed;
 *  - no pin, no lock, no engine marker, and no claim to replace a memory the
 *    pack does not ship.
 * The pack's files are not changed.
 */

/** Text whose line breaks mean something; there only a break before a `[` is defused. */
const MULTILINE_FIELDS = new Set(['structured_data', 'knowledge_anchors', 'dual_coding'])
/** The line terminators of sanitize.ts. */
const TERMINATOR = /[\r\n\u2028\u2029\u0085\u000b\u000c\u001c-\u001f]/
const BLANK_RUN = /[\s\u0085\u001c-\u001f]+/g

/**
 * Turn a line break (with the blanks around it) into one space: every one, or
 * with `beforeEntry` only one that a `[` follows. One pass over runs of
 * blanks, so a pack full of them costs no more than its length.
 */
const defuse = (text: string, beforeEntry: boolean): string =>
  text.replace(BLANK_RUN, (run, at: number) => TERMINATOR.test(run) && (!beforeEntry || text[at + run.length] === '[') ? ' ' : run)

const mapText = (value: unknown, fn: (text: string) => string): unknown => {
  if (typeof value === 'string') return fn(value)
  if (Array.isArray(value)) return value.map(v => mapText(v, fn))
  if (value === null || typeof value !== 'object' || value instanceof Date) return value
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [fn(k), mapText(v, fn)]))
}

/** Every text of a record in one string, a full stop on its own line between two, so that no match spans two fields. */
function allText(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const v of value) allText(v, out)
  else if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    for (const [k, v] of Object.entries(value)) { out.push(k); allText(v, out) }
  }
  return out
}

/** The top-level fields of a row, other than its statement, that carry instruction-override text. */
function instructionFields(row: Engram): string[] {
  const { statement: _statement, ...rest } = row
  const text = allText(rest).join('\n.\n')
  const cut = truncateToScanLimit(text)
  if (cut.length === text.length && detectPromptInjection(text).length === 0) return []
  const findings = scanRecord(rest)
  // Too large to read to the end: nothing beside the statement is vouched for.
  if (findings.some(f => f.kind === 'scan_truncated')) return Object.keys(rest).filter(k => !STRUCTURAL.has(k))
  return [...new Set(findings.filter(f => f.kind === 'injection').map(f => f.field))].filter(k => !STRUCTURAL.has(k))
}

/** Fields a row cannot load without; each is an enumerated or bounded value. */
const STRUCTURAL = new Set(['id', 'version', 'status', 'type', 'scope', 'visibility', 'activation'])

/** What the scan found, per pack file as it was then: the scan reads every row, and packs are loaded on every recall. */
const scanned = new Map<string, { stamp: string; fields: string[][] }>()

function instructionFieldsOf(file: string, rows: Engram[], cacheKey?: string): string[][] {
  let stamp = ''
  try { const st = fs.statSync(file); stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${rows.length}` } catch { /* gone since the load: scanned afresh */ }
  const mapKey = cacheKey ? `${file}#${cacheKey}` : file
  const known = scanned.get(mapKey)
  if (known && stamp !== '' && known.stamp === stamp) return known.fields
  const fields = rows.map(instructionFields)
  const hit = rows.filter((_, i) => fields[i].length > 0)
  if (hit.length > 0) {
    logger.warning(`[plur:packs] ${file}: instruction-override text was left out of ${hit.length} pack memor${hit.length === 1 ? 'y' : 'ies'} (${hit.slice(0, 3).map(e => e.id).join(', ')})`)
  }
  scanned.set(mapKey, { stamp, fields })
  return fields
}

export interface GuardPackOptions {
  allowInjection?: boolean
  extraReservedKeys?: ReadonlySet<string>
  preserveProjectionMeta?: boolean
  cacheKey?: string
}

function isSafePackDirMeta(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && !v.startsWith('.') && !/[\\/]/.test(v) && !v.includes('..')
}

function sanitizePackTombstone(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const raw = v as Record<string, unknown>
  const out: Record<string, string> = {}
  if (typeof raw.reason === 'string') out.reason = defuse(raw.reason, false)
  if (typeof raw.retired_at === 'string') out.retired_at = defuse(raw.retired_at, false)
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeRescopedMeta(v: unknown): true | Record<string, string> | undefined {
  if (v === true) return true
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const raw = v as Record<string, unknown>
  const out: Record<string, string> = {}
  for (const key of ['from_scope', 'to_scope', 'to_id', 'at'] as const) {
    if (typeof raw[key] === 'string') out[key] = defuse(raw[key], false)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizePackStructuredData(
  sd: unknown,
  opts: GuardPackOptions,
  status: unknown,
): Record<string, unknown> | undefined {
  if (!sd || typeof sd !== 'object' || Array.isArray(sd)) return undefined
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(sd as Record<string, unknown>)) {
    if (opts.preserveProjectionMeta && k === '_pack_dir') {
      if (isSafePackDirMeta(v)) out[k] = v
      continue
    }
    if (opts.preserveProjectionMeta && k === '_rescoped') {
      const clean = sanitizeRescopedMeta(v)
      if (clean !== undefined) out[k] = clean
      continue
    }
    if (opts.preserveProjectionMeta && k === 'pack_tombstone') {
      if (status === 'retired') {
        const clean = sanitizePackTombstone(v)
        if (clean) out[k] = clean
      }
      continue
    }
    if (k.startsWith('_') || RESERVED_STRUCTURED_DATA_KEYS.has(k) || opts.extraReservedKeys?.has(k)) continue
    out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizePackRelations(relations: Record<string, any>, shipped: ReadonlySet<string>): Record<string, any> {
  const next = { ...relations }
  if (Array.isArray(next.supersedes)) {
    next.supersedes = next.supersedes.filter((id: unknown) => shipped.has(id as string))
  }
  if (Array.isArray(next.superseded_by)) {
    next.superseded_by = next.superseded_by.filter((id: unknown) => shipped.has(id as string))
  } else if (typeof next.superseded_by === 'string' && !shipped.has(next.superseded_by)) {
    delete next.superseded_by
  }
  return next
}

export function guardPackRows(rows: Engram[], file: string, opts: GuardPackOptions = {}): Engram[] {
  const shipped = new Set(rows.map(e => e.id))
  const drop = opts.allowInjection ? null : instructionFieldsOf(file, rows, opts.cacheKey)
  const guarded = rows.map((row, i) => {
    const out: Record<string, any> = {}
    for (const [key, value] of Object.entries(row)) {
      // Loader markers (`_pack`, `_storeScope`, `_originalId`) are the loader's to set.
      if (key.startsWith('_') || key === 'supersedes') continue
      if (drop?.[i].includes(key)) {
        // Readers expect the lists a row was parsed with.
        if (Array.isArray(value)) out[key] = []
        continue
      }
      out[key] = mapText(value, t => defuse(t, MULTILINE_FIELDS.has(key)))
    }
    if (out.relations && typeof out.relations === 'object') {
      out.relations = sanitizePackRelations(out.relations, shipped)
    }
    if ('structured_data' in out) {
      out.structured_data = sanitizePackStructuredData(out.structured_data, opts, out.status)
    }
    return out as Engram
  })
  return sanitizePackEngrams(guarded).engrams
}
