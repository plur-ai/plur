/**
 * The write gate: the one place that decides what a save may store.
 *
 * Every way of saving a memory calls `admitWrite` before it touches a store:
 * a new save, a change to a memory's text, a merge, a meta memory, an import
 * (real run and dry run), a failure report, an ingest candidate, an
 * enrichment label, a shortened pin. Timeline text goes through it too, with
 * no statement.
 *
 * The checks run in one fixed order:
 *   1. normalise   the statement and the other text fields
 *   2. empty       a statement that is empty after step 1
 *   3. size        a statement over MAX_STATEMENT_BYTES
 *   4. credentials in the statement and in every other field (`scanRecord`),
 *                  then instruction-override text for an inferred write
 *                  then text the owner forgot by content (`suppressed`)
 *   5. sensitivity what the target scope's policy holds back
 *
 * Steps 1 to 4 repair or refuse. Step 5 reports: the caller holds the row
 * back from the shared scope, refuses or skips, as that path does.
 *
 * Extension write hooks attach right after a call to this gate, so a hook
 * sees normalised text. The gate itself calls no hook.
 */
import { collapseLineTerminators } from './sanitize.js'
import type { RecordFinding, SecretMatch } from './secrets.js'
import { scanRecord } from './secrets.js'
import { visibilityProblem } from './visibility.js'
import type { SuppressionHit } from './suppression-store.js'
import { PlurError } from './errors.js'

/** The longest statement a save or a text update may store, in UTF-8 bytes. */
export const MAX_STATEMENT_BYTES = 4096

/** What is being written. Used in messages; the checks are the same for all. */
export type WriteOperation =
  | 'learn'
  | 'update'
  | 'merge'
  | 'meta'
  | 'import'
  | 'ingest'
  | 'failure_report'
  | 'enrich'
  | 'pin_short_form'
  | 'timeline'

export type WriteChangeKind =
  | 'tool_envelope_removed'
  | 'unicode_normalised'
  | 'nul_escaped'
  | 'line_breaks_collapsed'
  | 'control_removed'
  | 'trimmed'
  | 'close_to_forgotten'

/** One repair the gate made, or one thing to tell the caller. Never a reason to refuse. */
export interface WriteChange {
  /** The field that was changed: `statement`, `rationale`, `tags[1]`. */
  field: string
  kind: WriteChangeKind
  /** One plain sentence, ready to show as a warning. */
  detail: string
}

export interface WriteRequest {
  operation: WriteOperation
  /**
   * The statement about to be stored. Left out for timeline text, and for an
   * update that does not change a memory's statement: then steps 2 and 3 do
   * not run.
   */
  statement?: unknown
  /** Every other field stored or rendered with it. */
  fields?: Record<string, unknown>
  /** The visibility the write names. Anything but private, public, template or nothing does not pass. */
  visibility?: unknown
  /** The scope it is written to, when the caller already knows it (step 5). */
  scope?: string
  /**
   * The statement arrived as a tool-call argument. Only then is tool-call
   * markup that a model appended after the statement cut off.
   */
  toolSupplied?: boolean
  /** Harvested text nobody asserted: instruction-override text is checked for too. */
  inferred?: boolean
  /** Names the caller in a message: `plur.learn`. */
  caller?: string
}

export interface WritePolicy {
  /** `config.allow_secrets`: credentials are stored, step 4 lets them through. */
  allowSecrets: boolean
  /**
   * Step 5: the hits the scope's sensitivity policy holds back, for the text
   * `sensitivityScanText` builds. The store's own policy function.
   */
  offendingForScope?: (text: string, scope: string) => SecretMatch[]
  /** What the owner forgot by content (#2021): an exact match refuses the write, a close one is reported. */
  suppressed?: (statement: string | undefined, fields: Record<string, unknown> | undefined) => SuppressionHit | null
}

export type WriteRefusalCode =
  | 'not_a_string'
  | 'empty'
  | 'too_long'
  | 'visibility'
  | 'credential'
  | 'scan_truncated'
  | 'injection'
  | 'suppressed'

export interface WriteAdmitted {
  ok: true
  /** The statement to store. Undefined when the request carried none. */
  statement: string | undefined
  /** The other fields to store, normalised. Undefined when the request carried none. */
  fields: Record<string, unknown> | undefined
  /** What was repaired, in the order it was done. */
  changes: WriteChange[]
  /** Step 5: what the target scope's policy holds back. Empty when no scope was given. */
  offending: SecretMatch[]
}

export interface WriteRefused {
  ok: false
  code: WriteRefusalCode
  /** One plain sentence saying why. Never contains the text that was refused. */
  reason: string
  /** The field a credential was found in. */
  field?: string
  /** The name of the pattern that matched. */
  pattern?: string
}

export type WriteAdmission = WriteAdmitted | WriteRefused

/** A save the gate refused. `code` says which check. */
export class WriteRefusedError extends PlurError {
  override readonly code: WriteRefusalCode
  readonly field?: string
  readonly pattern?: string
  constructor(refusal: WriteRefused) {
    super(refusal.code, refusal.reason)
    this.name = 'WriteRefusedError'
    this.code = refusal.code
    this.field = refusal.field
    this.pattern = refusal.pattern
  }
}

/** The error to throw for a refusal: a TypeError for a statement that is not text, as before the gate. */
export function refusalError(refusal: WriteRefused): Error {
  return refusal.code === 'not_a_string' ? new TypeError(refusal.reason) : new WriteRefusedError(refusal)
}

// A closing tag of the statement argument, then the start of the next
// argument: what a model leaves when it repeats the tool call inside the
// statement. `<parameter name=` alone is ordinary text and is kept.
const TOOL_ENVELOPE = /<\/(?:statement|parameter)>\s*<parameter name=/

// C0 controls and DEL. A statement is one line, so its line breaks are
// collapsed before this runs; a tab is kept everywhere.
const CONTROLS_IN_STATEMENT = /[\u0001-\u0008\u000b-\u001f\u007f]/g
// The other text fields keep their line breaks (LF, CR) as the product
// stores them today.
const CONTROLS_IN_TEXT = /[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g
const LINE_BREAK = /[\r\n\u2028\u2029\u0085\u000b\u000c\u001c-\u001f]/
const EDGES = /^[\s\u0085\u001c-\u001f]+|[\s\u0085\u001c-\u001f]+$/g
const NUL = /\u0000/g

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

function normaliseText(text: string, field: string, oneLine: boolean, changes: WriteChange[]): string {
  const note = (kind: WriteChangeKind, detail: string): void => { changes.push({ field, kind, detail: `${field}: ${detail}` }) }
  let out = text
  const composed = out.normalize('NFC')
  if (composed !== out) {
    note('unicode_normalised', 'converted to composed Unicode form (NFC), so the same text is found whichever form it is typed in')
    out = composed
  }
  const nuls = out.match(NUL)?.length ?? 0
  if (nuls > 0) {
    note('nul_escaped', `${count(nuls, 'NUL character', 'NUL characters')} written as the two characters \\0 (a store cannot hold a NUL)`)
    out = out.replace(NUL, '\\0')
  }
  let edgesCut = false
  if (oneLine) {
    // Breaks and spaces at either end are trimming; a break inside is collapsed.
    const inner = out.replace(EDGES, '')
    edgesCut = inner.length !== out.length
    if (LINE_BREAK.test(inner)) note('line_breaks_collapsed', 'line breaks replaced by spaces (a statement is one line)')
    out = collapseLineTerminators(inner)
  }
  const pattern = oneLine ? CONTROLS_IN_STATEMENT : CONTROLS_IN_TEXT
  const controls = out.match(pattern)?.length ?? 0
  if (controls > 0) {
    note('control_removed', `${count(controls, 'control character', 'control characters')} removed`)
    out = out.replace(pattern, '')
  }
  const trimmed = out.trim()
  if (trimmed !== out || edgesCut) note('trimmed', 'surrounding whitespace removed')
  return trimmed
}

/** NUL written as `\0` in every string below `value`. Returns `value` itself when nothing changed. */
function escapeNuls(value: unknown, path: string, changes: WriteChange[], depth = 0): unknown {
  if (typeof value === 'string') {
    const nuls = value.match(NUL)?.length ?? 0
    if (nuls === 0) return value
    changes.push({ field: path, kind: 'nul_escaped', detail: `${path}: ${count(nuls, 'NUL character', 'NUL characters')} written as the two characters \\0 (a store cannot hold a NUL)` })
    return value.replace(NUL, '\\0')
  }
  // Deeper than any record PLUR writes; `scanRecord` reports such a record as not fully scanned.
  if (value === null || typeof value !== 'object' || depth > 64) return value
  if (Array.isArray(value)) {
    let changed = false
    const out = value.map((item, i) => {
      const next = escapeNuls(item, `${path}[${i}]`, changes, depth + 1)
      if (next !== item) changed = true
      return next
    })
    return changed ? out : value
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return value
  let changed = false
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const next = escapeNuls(v, `${path}.${k}`, changes, depth + 1)
    if (next !== v) changed = true
    out[k] = next
  }
  return changed ? out : value
}

/**
 * Every field that is itself text (rationale, source, domain, a label) is
 * normalised; text nested deeper (a tag, a structured body) only has its NULs
 * written out, so a body keeps its bytes.
 */
function normaliseFields(fields: Record<string, unknown>, changes: WriteChange[]): Record<string, unknown> {
  let out = fields
  for (const [key, value] of Object.entries(fields)) {
    const next = typeof value === 'string' ? normaliseText(value, key, false, changes) : escapeNuls(value, key, changes)
    if (next !== value) {
      if (out === fields) out = { ...fields }
      out[key] = next
    }
  }
  return out
}

/**
 * The text step 5 reads: the statement, then the other fields as JSON. The
 * same text the sensitivity policy was given before the gate existed, so
 * moving the policy behind the gate changes none of its decisions.
 */
export function sensitivityScanText(statement: string | undefined, fields: Record<string, unknown> | undefined): string {
  const hasFields = fields !== undefined && Object.keys(fields).length > 0
  if (statement === undefined) return hasFields ? JSON.stringify(fields) : ''
  return hasFields ? `${statement}\n${JSON.stringify(fields)}` : statement
}

const SECRET_REFUSAL = (pattern: string): string =>
  `Secret detected in statement or context: ${pattern}. Use config.allow_secrets to override.`

/**
 * Decide whether a write may be stored, and in what form.
 *
 * Pure: reads nothing but its arguments, writes nothing. The same request
 * gives the same answer whichever path asks, which is what makes the stored
 * bytes, the refusals and the reported changes the same on every path.
 */
export function admitWrite(request: WriteRequest, policy: WritePolicy): WriteAdmission {
  const caller = request.caller ?? 'plur'
  const changes: WriteChange[] = []
  const badVisibility = visibilityProblem(request.visibility)
  if (badVisibility) return { ok: false, code: 'visibility', reason: `${caller}: ${badVisibility}`, field: 'visibility' }
  // The key decides: a caller with no statement leaves it out, so `undefined`
  // passed as a statement fails the text check like any other non-text.
  const hasStatement = 'statement' in request
  let statement: string | undefined

  if (hasStatement) {
    if (typeof request.statement !== 'string' || request.statement.length === 0) {
      return {
        ok: false, code: 'not_a_string',
        reason: `${caller}: statement must be a non-empty string, got ${typeof request.statement}`,
      }
    }
    // 1. Normalise.
    let raw = request.statement
    let envelopeOnly = false
    if (request.toolSupplied) {
      const cut = TOOL_ENVELOPE.exec(raw)
      if (cut) {
        const removed = raw.length - cut.index
        raw = raw.slice(0, cut.index)
        envelopeOnly = raw.trim().length === 0
        changes.push({
          field: 'statement', kind: 'tool_envelope_removed',
          detail: `statement: ${count(removed, 'character', 'characters')} of tool-call markup after the statement removed (the call was repeated inside the statement argument)`,
        })
      }
    }
    statement = normaliseText(raw, 'statement', true, changes)
    // 2. Empty after normalising.
    if (statement.length === 0) {
      return {
        ok: false, code: 'empty',
        reason: `${caller}: statement is empty after normalising: ${envelopeOnly
          ? 'it held only tool-call markup'
          : 'it held only whitespace, line breaks or control characters'}`,
      }
    }
    // 3. Size.
    const bytes = Buffer.byteLength(statement, 'utf8')
    if (bytes > MAX_STATEMENT_BYTES) {
      return {
        ok: false, code: 'too_long',
        reason: `${caller}: statement is ${bytes} bytes, over the limit of ${MAX_STATEMENT_BYTES} bytes. `
          + `Keep the statement to the one assertion and put the detail in the rationale or the source.`,
      }
    }
  }

  const fields = request.fields === undefined ? undefined : normaliseFields(request.fields, changes)

  // 4. Credentials, in every field. One walk; the findings name their field.
  const record: Record<string, unknown> = { ...(fields ?? {}) }
  if (statement !== undefined) record.statement = statement
  // Nothing reads the findings when credentials are allowed and the write is not inferred.
  const findings: RecordFinding[] = policy.allowSecrets && !request.inferred ? [] : scanRecord(record)
  if (!policy.allowSecrets) {
    const credential = findings.find(f => f.kind === 'credential')
    if (credential) {
      return { ok: false, code: 'credential', reason: SECRET_REFUSAL(credential.pattern), field: credential.field, pattern: credential.pattern }
    }
    const truncated = findings.find(f => f.kind === 'scan_truncated')
    if (truncated) {
      return {
        ok: false, code: 'scan_truncated',
        reason: `${caller}: refused, because the content could not be checked for credentials to the end `
          + `(${truncated.match}). Use config.allow_secrets to override.`,
        field: truncated.field,
      }
    }
  }
  if (request.inferred) {
    const injection = findings.find(f => f.kind === 'injection')
    if (injection) {
      return {
        ok: false, code: 'injection',
        reason: `Prompt injection pattern detected in an auto-harvested (claim_class: 'inferred') statement or context: `
          + `${injection.pattern}. Refusing the write.`,
        field: injection.field, pattern: injection.pattern,
      }
    }
  }

  const forgotten = policy.suppressed?.(statement, fields)
  if (forgotten?.match === 'exact') {
    return {
      ok: false, code: 'suppressed',
      reason: `${caller}: refused, because it holds something the owner had forgotten by its content (${forgotten.id}). `
        + `The owner can allow it again in a terminal: ${forgotten.lift ?? `plur forget --lift ${forgotten.id}`}`,
    }
  }
  if (forgotten) {
    changes.push({
      field: 'statement', kind: 'close_to_forgotten',
      detail: `close to something the owner had forgotten by its content (${forgotten.id}); saved, but check that it should be`,
    })
  }

  // 5. Sensitivity, by scope.
  const offending = request.scope !== undefined && policy.offendingForScope
    ? policy.offendingForScope(sensitivityScanText(statement, fields), request.scope)
    : []

  return { ok: true, statement, fields, changes, offending }
}

/**
 * Copy onto `target` the fields the gate repaired (`after` against `before`).
 * `structured_data` is merged, not replaced: the copy the gate was given
 * leaves out PLUR's own bookkeeping keys, which must stay on the row.
 */
export function applyRepairedFields(
  target: Record<string, unknown>,
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
): void {
  if (!before || !after || before === after) return
  for (const [key, value] of Object.entries(after)) {
    if (value === before[key]) continue
    target[key] = key === 'structured_data' && value !== null && typeof value === 'object' && !Array.isArray(value)
      ? { ...(target.structured_data as Record<string, unknown> | undefined), ...(value as Record<string, unknown>) }
      : value
  }
}

const LONG_STATEMENT_CHARS = 600

/** The changes as the plain sentences a tool reports under `warnings`, and one for a statement too long to be read (#1784). */
export function changeWarnings(changes: WriteChange[], statement = ''): string[] {
  return [...changes.map(c => c.detail), ...(statement.length > LONG_STATEMENT_CHARS
    ? [`The statement is ${statement.length} characters; past ${LONG_STATEMENT_CHARS} it is rarely read or found. Keep the rule, and move the reason to rationale and the origin to source, or split it.`]
    : [])]
}
