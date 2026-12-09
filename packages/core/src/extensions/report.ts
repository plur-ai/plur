/**
 * What extensions returned and did during one operation: the value that
 * becomes `result.extensions`.
 */
import { isPlainObject } from '../canonical-json.js'
import type { ExtensionReport, ExtensionReportEntry, ExtensionsResult } from './types.js'
import { PlurError } from '../errors.js'

/** The most data one extension may return for one call: 8 KB of JSON. */
export const EXTENSION_DATA_CAP_BYTES = 8 * 1024

/** The longest reason or error text kept in a report entry. */
const REASON_MAX_CHARS = 300

type Section = Exclude<keyof ExtensionReport, 'context' | 'labels'>

/** A reason as it is kept: one line, bounded. */
export function boundedReason(text: unknown, fallback = 'no reason given'): string {
  const s = typeof text === 'string' && text.trim() ? text.trim() : fallback
  const oneLine = s.replace(/\s+/g, ' ')
  return oneLine.length > REASON_MAX_CHARS ? oneLine.slice(0, REASON_MAX_CHARS - 1) + '…' : oneLine
}

/**
 * Collects one operation's returned data and report entries.
 *
 * Data is kept as a JSON copy taken when the hook returned, so nothing an
 * extension does to its object afterwards reaches the caller's result.
 */
export class OperationReport {
  private data: Map<string, unknown> | null = null
  private sections: Partial<Record<Section, ExtensionReportEntry[]>> | null = null
  /** Text for the model that has no block to go into (recall). */
  context: Array<{ extension: string; text: string }> = []
  /** Labels on served items, by memory id. */
  labels: Record<string, { extension: string; label: string }> = {}

  /** Record one entry in a section of the report. */
  add(section: Section, entry: ExtensionReportEntry): void {
    const sections = (this.sections ??= {})
    ;(sections[section] ??= []).push({ ...entry, reason: boundedReason(entry.reason) })
  }

  /**
   * Keep what a hook returned as `data`. When several hooks of one extension
   * return objects in one operation, later keys win; any other value replaces
   * what was there. A value that has no JSON form is dropped and reported.
   */
  addData(extension: string, value: unknown): void {
    if (value === undefined) return
    let copy: unknown
    try {
      const json = JSON.stringify(value)
      if (json === undefined) throw new Error('no JSON form')
      copy = JSON.parse(json)
    } catch {
      this.add('warnings', { extension, hook: 'data', reason: 'returned data is not JSON-serialisable; dropped' })
      return
    }
    const data = (this.data ??= new Map())
    const prev = data.get(extension)
    data.set(extension, isPlainObject(prev) && isPlainObject(copy) ? { ...prev, ...copy } : copy)
  }

  /**
   * `result.extensions` for this operation, or undefined when no extension
   * returned or did anything, so a result with nothing to report gains no key.
   * An extension's data over the cap is always dropped whole, and the report
   * says so.
   */
  result(): ExtensionsResult | undefined {
    const out: Record<string, unknown> = {}
    let any = false
    for (const [extension, value] of this.data ?? []) {
      const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8')
      if (bytes > EXTENSION_DATA_CAP_BYTES) {
        this.add('warnings', { extension, hook: 'data', reason: `returned data is ${bytes} bytes, over the ${EXTENSION_DATA_CAP_BYTES}-byte limit; dropped` })
        this.data!.delete(extension)
        continue
      }
      out[extension] = value
      any = true
    }
    const s = this.sections
    const labelled = Object.keys(this.labels).length > 0
    if (!any && !s && !this.context.length && !labelled) return undefined
    const report: ExtensionReport = { skipped: s?.skipped ?? [], refused: s?.refused ?? [], warnings: s?.warnings ?? [] }
    if (s?.held) report.held = s.held
    if (s?.removed) report.removed = s.removed
    if (s?.adjusted) report.adjusted = s.adjusted
    if (s?.added) report.added = s.added
    if (this.context.length) report.context = this.context
    if (labelled) report.labels = this.labels
    out.report = report
    return out as ExtensionsResult
  }
}

/** A save or a search an extension refused. `extension` names it; the message gives its reason. */
export class ExtensionRefusedError extends PlurError {
  override readonly code = 'extension_refused' as const
  constructor(readonly extension: string, readonly what: 'save' | 'search', reason: string, readonly extensions?: ExtensionsResult) {
    super('extension_refused', reason.includes(`"${extension}"`) ? `${what === 'save' ? 'Not saved' : 'Not searched'}: ${reason}` : `${what === 'save' ? 'Not saved' : 'Not searched'}: extension "${extension}" refused it: ${reason}`)
    this.name = 'ExtensionRefusedError'
  }
}
