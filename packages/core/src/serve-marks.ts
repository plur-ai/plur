/**
 * What a served memory must be shown with: waiting for review, replaced, out of
 * its dates, forgotten. One reading for every surface, so the tools, the
 * commands and the plugins say the same thing about the same memory.
 *
 * Read from the memory itself. A replaced memory is marked whenever it carries
 * a replacement link, whether or not the replacement can be found.
 * @module
 */
import { readersText } from './readers.js'
import type { ServableEngram, ServeMark } from './serve-rule.js'
import { isExpired, isNotYetValid } from './validity.js'

export interface ServeMarks {
  marks: ServeMark[]
  /** Ids that replaced the memory; present with the `replaced` mark. */
  replaced_by?: string[]
}

/** Who a memory is for, on a result whose memory names its readers. */
export interface ReaderFields { author?: string; readers?: string }

/** The fields read here; loose, because a plugin may hold a partial row. */
type MarkedRow = Partial<Pick<ServableEngram, 'status' | 'commitment' | 'temporal'>> & { relations?: { superseded_by?: unknown } | null; readers?: unknown; attribution?: { asserted_by?: string } | null }

const ENGRAM_ID = /^(ENG|ABS|META)-[A-Za-z0-9-]+$/

/** The marks of a memory, empty when there is nothing to say. `nowMs` judges the dates; the present moment when absent. */
export function serveMarks(engram: MarkedRow, nowMs: number = Date.now()): ServeMarks {
  const marks: ServeMark[] = []
  if (engram.status !== undefined && engram.status !== 'active') marks.push('forgotten')
  if (engram.commitment === 'draft') marks.push('awaiting_review')
  const links = engram.relations?.superseded_by
  const replaced = Array.isArray(links) && links.length > 0
  if (replaced) marks.push('replaced')
  // As in the rule: a bound that is not text is no bound.
  const t = engram.temporal
  if (typeof t?.valid_from === 'string' && isNotYetValid(t, nowMs)) marks.push('not_yet_valid')
  if (typeof t?.valid_until === 'string' && isExpired(t, nowMs)) marks.push('expired')
  // A link is row content: only what reads as an id is repeated.
  return replaced
    ? { marks, replaced_by: links.filter((id): id is string => typeof id === 'string' && ENGRAM_ID.test(id)) }
    : { marks }
}

/** The marks as text to put after a statement: ` [waiting for review] [replaced by ENG-…]`, or nothing. */
export function serveMarkText(engram: MarkedRow, nowMs?: number): string {
  const { marks, replaced_by } = serveMarks(engram, nowMs)
  return marks.map(mark => {
    switch (mark) {
      case 'awaiting_review': return ' [waiting for review]'
      case 'replaced': return replaced_by?.length ? ` [replaced by ${replaced_by.join(', ')}]` : ' [replaced]'
      case 'not_yet_valid': return ' [not valid yet]'
      case 'expired': return ' [expired]'
      case 'forgotten': return ' [forgotten]'
      default: return ''
    }
  }).join('') + (readersText(engram) ? ` [only for ${readersText(engram)}]` : '')
}

/** The same marks as fields of a JSON result; no field at all when there is nothing to say. */
export function serveMarkFields(engram: MarkedRow, nowMs?: number): Partial<ServeMarks> & ReaderFields {
  const found = serveMarks(engram, nowMs)
  const readers = readersText(engram)
  const author = engram.attribution?.asserted_by
  return { ...(found.marks.length > 0 ? found : {}), ...(readers ? { readers, ...(author ? { author } : {}) } : {}) }
}
