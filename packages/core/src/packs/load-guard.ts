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

function instructionFieldsOf(file: string, rows: Engram[]): string[][] {
  let stamp = ''
  try { const st = fs.statSync(file); stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${rows.length}` } catch { /* gone since the load: scanned afresh */ }
  const known = scanned.get(file)
  if (known && stamp !== '' && known.stamp === stamp) return known.fields
  const fields = rows.map(instructionFields)
  const hit = rows.filter((_, i) => fields[i].length > 0)
  if (hit.length > 0) {
    logger.warning(`[plur:packs] ${file}: instruction-override text was left out of ${hit.length} pack memor${hit.length === 1 ? 'y' : 'ies'} (${hit.slice(0, 3).map(e => e.id).join(', ')})`)
  }
  scanned.set(file, { stamp, fields })
  return fields
}

export function guardPackRows(rows: Engram[], file: string, opts: { allowInjection?: boolean } = {}): Engram[] {
  const shipped = new Set(rows.map(e => e.id))
  const drop = opts.allowInjection ? null : instructionFieldsOf(file, rows)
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
    if (out.relations && Array.isArray(out.relations.supersedes)) {
      out.relations = { ...out.relations, supersedes: out.relations.supersedes.filter((id: unknown) => shipped.has(id as string)) }
    }
    const sd = out.structured_data
    if (sd && typeof sd === 'object' && !Array.isArray(sd)) {
      const filtered = Object.entries(sd).filter(([k]) => !k.startsWith('_') && !RESERVED_STRUCTURED_DATA_KEYS.has(k))
      out.structured_data = filtered.length > 0 ? Object.fromEntries(filtered) : undefined
    }
    return out as Engram
  })
  return sanitizePackEngrams(guarded).engrams
}
