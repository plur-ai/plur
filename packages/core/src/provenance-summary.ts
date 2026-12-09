/**
 * Human-readable and machine-actionable summary of a W3C PROV JSON-LD
 * provenance record (extracted from `provenance.ts`).
 */
import { bidiIsolate, LICENCE_MEANING } from './provenance-licenses.js'
import { isWithheld, LICENSE_SOURCES, readableAgent, type LicenseSource } from './provenance.js'

type Node = Record<string, unknown>

export interface ProvenanceSummary {
  engram_id: string
  /** True when this must not leave the machine. */
  private: boolean
  /** Machine-readable answers mirroring `lines`. */
  fields: {
    says?: string
    scope?: string
    visibility?: string
    /** May this memory LEAVE this machine at all? Fails closed to false when unanswered. */
    may_leave_this_machine: boolean
    /** Fail-closed reuse booleans: always false unless established by a recognised, chosen licence. */
    may_reuse_commercially: boolean
    may_redistribute: boolean
    licence_recognised: boolean
    /** Did somebody pick this licence, or is it the schema default? */
    licence_chosen: boolean
    asserted_by?: string
    /** An identity was supplied. NOT that anybody verified it. */
    identity_stated?: boolean
    written_by?: string
    revision_of?: string[]
    superseded_by?: string[]
    model?: string
    on_behalf_of?: string
    claim_class?: string
    claim_meaning?: string
    first_written?: string
    came_from?: { value: string; is_link: boolean }
    /** Engrams this one was derived from, when it was built out of others. */
    derived_from?: string[]
    licence?: { name: string; chosen: boolean; meaning?: string; source?: LicenseSource }
    recorded_steps?: number
    retired?: boolean
  }
  /** Plain-language lines, ready to print. */
  lines: string[]
  /** What could not be determined, named rather than left blank. */
  missing: string[]
  /** True when every one of the five questions has an answer. */
  complete: boolean
}

const CLAIM_MEANING: Record<string, string> = {
  observed: 'a record of something that happened',
  documented: 'taken from prose a human wrote',
  structural: 'read off the shape of a thing',
  asserted: 'someone stated it outright, rather than a model working it out',
  inferred: 'worked out by a model',
  revised: 'a rewrite of an earlier version',
}

const wasDecided = (source: LicenseSource) => source === 'chosen' || source === 'configuredDefault'
const at = (n: unknown) => String((n as { '@value'?: string })?.['@value'] ?? n ?? '')
const idOf = (n: unknown) => String((n as { '@id'?: string })?.['@id'] ?? '').replace(/^engram:/, '')

function summariseAgents(
  graph: Node[],
  subject: Node | undefined,
  fields: ProvenanceSummary['fields'],
  lines: string[],
  missing: string[],
): void {
  const who = subject?.['prov:wasAttributedTo']
  if (who) {
    const plain = bidiIsolate(readableAgent(idOf(who).replace(/^agent\//, '')))
    fields.asserted_by = plain
    fields.identity_stated = plain !== 'unidentified'
    lines.push(plain === 'unidentified'
      ? 'Asserted by   nobody identified — no identity was configured at the time'
      : `Asserted by   ${plain}`)
    if (plain === 'unidentified') {
      missing.push('who asserted it — the writer recorded that nobody was identified')
    }
  } else {
    missing.push('who asserted it')
  }

  const softwareAgents = graph.filter(n => {
    const t = n['@type']
    return Array.isArray(t) && t.includes('prov:SoftwareAgent') && !t.includes('pa:AIModel')
  })
  const written = softwareAgents.map(n => {
    const name = n['engram:runtimeName'] ?? n['engram:toolName']
    const version = n['engram:runtimeVersion'] ?? n['engram:toolVersion']
    return name ? `${name}${version ? ` ${version}` : ''}` : undefined
  }).filter(Boolean) as string[]
  if (written.length) {
    fields.written_by = written.join(', ')
    lines.push(`Written by    ${fields.written_by}`)
  }

  const modelNode = graph.find(n => {
    const t = n['@type']
    return Array.isArray(t) && t.includes('pa:AIModel')
  })
  if (modelNode?.['engram:modelName']) {
    fields.model = String(modelNode['engram:modelName'])
    const promptVersion = modelNode['engram:promptVersion']
    lines.push(`Model         ${fields.model}${promptVersion ? ` (prompt version ${promptVersion})` : ''}`)
  }

  const behalf = graph.find(n => n['prov:actedOnBehalfOf'])?.['prov:actedOnBehalfOf']
  if (behalf) {
    fields.on_behalf_of = readableAgent(idOf(behalf).replace(/^agent\//, ''))
    lines.push(`On behalf of  ${fields.on_behalf_of}`)
  }
}

function summariseClaimAndOrigin(
  subject: Node | undefined,
  fields: ProvenanceSummary['fields'],
  lines: string[],
  missing: string[],
): void {
  const claim = subject?.['engram:claimClass'] as string | undefined
  if (claim) {
    fields.claim_class = claim
    fields.claim_meaning = CLAIM_MEANING[claim]
    lines.push(`Kind of claim ${claim} — ${CLAIM_MEANING[claim] ?? 'unknown kind'}`)
  } else {
    missing.push('what kind of claim it is — whether a person stated it or a model worked it out')
  }

  const when = subject?.['prov:generatedAtTime']
  if (when) {
    fields.first_written = at(when)
    lines.push(`First written ${at(when).slice(0, 10)}`)
  } else {
    missing.push('when it was written')
  }

  const source = subject?.['prov:hadPrimarySource']
  const note = subject?.['engram:sourceNote']
  const derived = subject?.['prov:wasDerivedFrom']
  if (source) {
    fields.came_from = { value: idOf(source) || String(source), is_link: true }
    lines.push(`Came from     ${fields.came_from.value}`)
  } else if (note) {
    fields.came_from = { value: String(note), is_link: false }
    lines.push(`Came from     ${note}  (a note, not a link)`)
  }
  if (derived) {
    const parents = (Array.isArray(derived) ? derived : [derived]).map(idOf).filter(Boolean)
    if (parents.length) {
      fields.derived_from = parents
      lines.push(`Derived from  ${parents.join(', ')}`)
    }
  }
  if (!source && !note && !fields.derived_from) missing.push('what it came from')
}

function summariseLicence(
  subject: Node | undefined,
  isPrivate: boolean,
  visibility: string | undefined,
  fields: ProvenanceSummary['fields'],
  lines: string[],
  missing: string[],
): void {
  const licence = subject?.['engram:license'] as string | undefined
  // A record without a known licence source always fails closed as schemaDefault.
  const recordedSource = subject?.['engram:licenseSource'] as LicenseSource | undefined
  const sourceKnown = recordedSource !== undefined && LICENSE_SOURCES.has(recordedSource)
  const licenceSource: LicenseSource = sourceKnown ? recordedSource! : 'schemaDefault'
  const defaulted = !wasDecided(licenceSource)
  if (!licence) {
    missing.push('whether you may reuse it')
    return
  }

  const meaning = LICENCE_MEANING[licence.trim().toLowerCase()]
  fields.licence = { name: licence, chosen: !defaulted, meaning, ...(sourceKnown ? { source: licenceSource } : {}) }

  const policy = subject?.['odrl:hasPolicy'] as Node | undefined
  const recognised = policy?.['engram:licenseRecognised'] !== false && policy !== undefined
  fields.licence_recognised = recognised
  fields.licence_chosen = !defaulted
  if (!recognised) {
    fields.may_reuse_commercially = false
    fields.may_redistribute = false
  }
  const policyNote = policy?.['engram:note']
  if (policyNote) lines.push(`              ${String(policyNote).split('. ')[0]}.`)
  if (recognised && policy) {
    const forbidden = ((policy['odrl:prohibition'] ?? []) as Node[]).map(x => x['odrl:action'])
    const permitted = ((policy['odrl:permission'] ?? []) as Node[])
      .flatMap(x => (Array.isArray(x['odrl:action']) ? x['odrl:action'] : [x['odrl:action']]))
    fields.may_reuse_commercially = !forbidden.includes('odrl:commercialize')
    fields.may_redistribute = permitted.includes('odrl:distribute') && !forbidden.includes('odrl:distribute')
  }
  if (licenceSource === 'schemaDefault') {
    fields.may_reuse_commercially = false
    fields.may_redistribute = false
  }

  const reads = meaning ? ` \u2014 ${meaning}` : ' \u2014 not one we recognise, read it yourself'
  lines.push(`Licence       ${licence}${reads}`)
  if (defaulted) {
    lines.push(!sourceKnown
      ? '              The record does not say whether anybody chose this licence.'
      : licenceSource === 'inheritedFromPack'
        ? '              Inherited from the pack; nobody licensed this memory itself.'
        : '              Nobody chose this licence; it is the default.')
    missing.push(!sourceKnown
      ? 'whether this licence was chosen; the record does not say'
      : licenceSource === 'inheritedFromPack'
        ? 'a licence for this memory itself; the pack\'s licence above is what applies'
        : 'a licence was never chosen; the default above applies')
  }
  if (isPrivate) {
    lines.push(visibility === 'private'
      ? '              Not permission to share: this memory is marked private.'
      : '              Not permission to share: this memory has not been cleared to leave this machine (not marked public).')
  }
}

function summariseHistoryAndRelations(
  graph: Node[],
  subject: Node | undefined,
  fields: ProvenanceSummary['fields'],
  lines: string[],
): void {
  const activities = graph.filter(n => {
    const t = n['@type']
    return Array.isArray(t) && t.includes('prov:Activity')
  })
  if (activities.length) {
    fields.recorded_steps = activities.length
    const names = activities.map(a => {
      const t = (a['@type'] as string[]).find(x => x.startsWith('engram:')) ?? ''
      return t.replace('engram:', '').toLowerCase()
    })
    lines.push(`History       ${names.join(', ')}`)
  }

  if (subject?.['prov:wasInvalidatedBy']) {
    fields.retired = true
    lines.push('Status        RETIRED — this memory is no longer believed')
  }

  const replacedBy = subject?.['engram:supersededBy']
  if (replacedBy) {
    const ids = (Array.isArray(replacedBy) ? replacedBy : [replacedBy]).map(idOf).filter(Boolean)
    if (ids.length) {
      fields.superseded_by = ids
      lines.splice(0, 0, `SUPERSEDED    replaced by ${ids.join(', ')} — prefer that one`)
    }
  }

  const revisionOf = subject?.['prov:wasRevisionOf']
  if (revisionOf) {
    const parents = (Array.isArray(revisionOf) ? revisionOf : [revisionOf]).map(idOf).filter(Boolean)
    if (parents.length) {
      fields.revision_of = parents
      lines.splice(1, 0, `Replaces      ${parents.join(', ')}`)
    }
  }
}

/**
 * Turn a JSON-LD provenance record into a human- and machine-readable summary.
 * Reuse permissions fail closed on unrecognised/unchosen licences, and a licence
 * never answers whether the memory may be shared.
 */
export function summariseProvenance(record: Node): ProvenanceSummary {
  const graph = (record['@graph'] as Node[]) ?? []
  const subject = graph.find(n => {
    const types = n['@type']
    return Array.isArray(types) && types.includes('engram:Engram')
  })
  const engramId = String(subject?.['@id'] ?? '').replace(/^engram:/, '')

  const lines: string[] = []
  const missing: string[] = []
  const fields: ProvenanceSummary['fields'] = {
    // Fails closed to false when the record does not answer whether a memory may leave.
    may_leave_this_machine: false,
    // Fails closed to false when nothing establishes commercial reuse.
    may_reuse_commercially: false,
    may_redistribute: false,
    licence_recognised: false,
    licence_chosen: false,
  }

  const statement = subject?.['prov:value']
  if (statement) {
    fields.says = String(statement)
    lines.push(`Says          ${String(statement).slice(0, 90)}`)
  }

  const scope = subject?.['engram:scope'] as string | undefined
  const visibility = subject?.['engram:visibility'] as string | undefined
  const shareAnswer = subject?.['engram:maySharePlainly']
  const isPrivate = !subject
    ? true
    : typeof shareAnswer === 'boolean' ? !shareAnswer : isWithheld({ scope, visibility })
  fields.scope = scope
  fields.visibility = visibility
  fields.may_leave_this_machine = !isPrivate
  if (scope) lines.push(`Scope         ${scope}${visibility ? `, ${visibility}` : ''}`)

  summariseAgents(graph, subject, fields, lines, missing)
  summariseClaimAndOrigin(subject, fields, lines, missing)
  summariseLicence(subject, isPrivate, visibility, fields, lines, missing)
  summariseHistoryAndRelations(graph, subject, fields, lines)

  return {
    engram_id: engramId,
    private: isPrivate,
    fields,
    lines: lines.map(oneLine),
    missing,
    // A retired or superseded memory is never reported as complete.
    complete: missing.length === 0 && !fields.retired && !fields.superseded_by,
  }
}

/** Line breaks, control, direction and zero-width characters become a space. The isolates {@link bidiIsolate} adds stay. */
function oneLine(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\p{Cc}\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066\u2067\ufeff]+/gu, ' ')
}

/** Render a summary as text, ready to print. */
export function renderProvenanceSummary(summary: ProvenanceSummary): string {
  const out: string[] = []
  out.push(`Where ${summary.engram_id} came from`)
  out.push('='.repeat(`Where ${summary.engram_id} came from`.length))
  out.push('')
  for (const line of summary.lines) out.push(`  ${line}`)

  if (summary.missing.length) {
    out.push('')
    out.push('  Not recorded:')
    for (const gap of summary.missing) out.push(`    - ${gap}`)
    out.push('')
    out.push('  These are not guesses left blank — nothing recorded them.')
  }
  return out.join('\n')
}
