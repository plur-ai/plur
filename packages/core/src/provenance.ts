/**
 * Build a provenance record for an engram: what produced it, what it came from,
 * who is answerable, when, and under what reuse terms — as JSON-LD in the W3C
 * PROV vocabulary. Spec: `spec/ENGRAM-PROVENANCE-PROFILE.md`; examples:
 * `spec/examples/`.
 * - **A view, not a store:** built on demand from the engram plus the history
 *   log; if record and stores disagree, the stores win (ADR-0002).
 * - **A record you send stands on its own:** it refers to nothing outside itself.
 * - **Never invent an agent:** an unknown actor means the relationship is omitted.
 */
import type { HistoryEvent } from './history.js'
import { LICENCE_POLICY, licenceId, licencePolicy } from './provenance-licenses.js'
import { renderProvenanceSummary, summariseProvenance, type ProvenanceSummary } from './provenance-summary.js'
import type { Engram } from './schemas/engram.js'
import { isSharedScope } from './scope-util.js'
import { effectiveVisibility } from './visibility.js'

export { LICENCE_POLICY, licenceId, licencePolicy }
export { renderProvenanceSummary, summariseProvenance, type ProvenanceSummary }

const PROV = 'http://www.w3.org/ns/prov#'
const ENGRAM_NS = 'https://plur.ai/ns/engram#'

/** Prefixes every record declares, so each name says which vocabulary it is from. */
const CONTEXT: Record<string, string> = {
  prov: PROV,
  engram: ENGRAM_NS,
  pa: 'https://w3id.org/prov-agent#',
  odrl: 'http://www.w3.org/ns/odrl/2/',
  xsd: 'http://www.w3.org/2001/XMLSchema#',
}

/** Which history event becomes which kind of activity (never emits unmapped events). */
const ACTIVITY_OF: Record<string, string> = {
  engram_created: 'engram:Learn',
  engram_updated: 'engram:Revise',
  engram_merged: 'engram:Consolidate',
  engram_promoted: 'engram:Promote',
  procedure_evolved: 'engram:Revise',
  engram_retired: 'engram:Retire',
  engram_decremented: 'engram:Dereference',
  recurrence_detected: 'engram:Recur',
  contradiction_detected: 'engram:DetectTension',
  feedback_received: 'engram:Feedback',
  co_injection: 'engram:Inject',
  injection_outcome: 'engram:Outcome',
}

/** Extra fields for a particular field of work; a domain extension can only add fields under its own prefix and can never redefine a core term. */
export interface DomainExtension {
  /** Prefixes this domain declares, e.g. `{ geo: 'https://example.org/geo#' }`. */
  namespaces: Record<string, string>
  /** Attributes to add to the engram, e.g. `{ 'geo:parcelId': '1234' }`. */
  attributes: Record<string, unknown>
}

const RESERVED_PREFIXES = new Set(['prov', 'engram', 'pa', 'odrl', 'xsd'])

/** Refuse a domain extension that would collide with the core vocabulary. */
export function assertDomainFields(extension: DomainExtension): void {
  for (const prefix of Object.keys(extension.namespaces)) {
    if (RESERVED_PREFIXES.has(prefix)) {
      throw new Error(
        `provenance: the prefix "${prefix}" belongs to the core vocabulary and cannot be redefined. `
        + `Use your own prefix for domain-specific fields.`,
      )
    }
  }
  for (const key of Object.keys(extension.attributes)) {
    const prefix = key.includes(':') ? key.slice(0, key.indexOf(':')) : ''
    if (!prefix) {
      throw new Error(
        `provenance: the attribute "${key}" has no prefix. Every domain field needs one, `
        + `so a reader can tell which vocabulary it belongs to.`,
      )
    }
    if (RESERVED_PREFIXES.has(prefix)) {
      throw new Error(
        `provenance: the attribute "${key}" uses the core prefix "${prefix}". `
        + `A domain must not redefine a core term. Use your own prefix.`,
      )
    }
    if (!(prefix in extension.namespaces)) {
      throw new Error(
        `provenance: the attribute "${key}" uses the prefix "${prefix}", which is not declared. `
        + `Add it to namespaces so a reader knows what it means.`,
      )
    }
  }
}

/** Options for building a provenance record; not knowing whether a scope is server-backed can only ever make the record more restrictive. */
export interface ProvenanceOptions {
  /** Extra fields for a particular field of work. */
  domain?: DomainExtension
  /** `portable` (default) stands on its own for sharing; `local` may refer to local identifiers. */
  mode?: 'portable' | 'local'
  /** Engram IDs the recipient of a portable record can resolve (pack members). */
  members?: Set<string>
  /** Include the engram's own text. Off by default. */
  includeStatement?: boolean
  /** Fixed time, for tests. Defaults to now. */
  now?: string
  /** Licence on the pack this engram is exported inside, if any. */
  packLicense?: string
  /** Identity of that pack, as `<name>@<version>`. */
  packId?: string
  /** Licence configured by the user (`provenance.default_license`). */
  configuredLicense?: string
  /** True when the engram's scope is backed by a remote store on this install. */
  remoteBacked?: boolean
}

/** Where an engram's effective licence came from. */
export type LicenseSource = 'chosen' | 'inheritedFromPack' | 'configuredDefault' | 'schemaDefault'

/** Closed set behind `LicenseSource` for readers of external records (profile §8.4). */
export const LICENSE_SOURCES: ReadonlySet<LicenseSource> = new Set<LicenseSource>([
  'chosen', 'inheritedFromPack', 'configuredDefault', 'schemaDefault',
])

const wasDecided = (source: LicenseSource) => source === 'chosen' || source === 'configuredDefault'

const LICENSE_SOURCE_NOTE: Record<LicenseSource, string | undefined> = {
  chosen: undefined,
  inheritedFromPack:
    'This licence is the pack\'s, not this memory\'s. Whoever assembled the pack granted '
    + 'it; nobody recorded a licence for this memory itself, and the assembler may not hold '
    + 'rights over its content.',
  configuredDefault:
    'Nobody picked this licence for this memory. It is the default its author configured, '
    + 'so it was chosen once rather than chosen here.',
  schemaDefault:
    'Nobody chose this licence at any point. It is the schema default, and it is the only '
    + 'value in this record that was not recorded by somebody.',
}

type Node = Record<string, unknown>

const instant = (iso: string) => ({ '@value': iso, '@type': 'xsd:dateTime' })

/** When the engram was first written. `temporal.learned_at` is absent on ordinary engrams. */
function bornAt(engram: Engram): string | undefined {
  const t = engram.temporal?.learned_at
  if (typeof t === 'string') return t
  const stamps = (engram.sources ?? []).map(s => s?.stored_at).filter((x): x is string => typeof x === 'string')
  return stamps.length ? stamps.sort()[0] : undefined
}

/**
 * Has this memory NOT been cleared to leave this machine? Private memories, or
 * scopes that stay on this machine without explicit public visibility, are always withheld.
 * Model: spec/formal/PlurSpec/R2CoreA.lean §1 (`withheld_iff`).
 */
export function isWithheld(
  engram: { scope?: unknown; visibility?: unknown },
  remoteBacked = false,
): boolean {
  const visibility = effectiveVisibility(engram)
  if (visibility === 'private') return true
  const scope = typeof engram.scope === 'string' ? engram.scope : undefined
  const leaves = scope !== undefined && (isSharedScope(scope) || remoteBacked)
  return !leaves && visibility !== 'public'
}

/** Turn a name for somebody into a valid identifier in the record. */
function agentId(name: string): string {
  const normal = name.normalize('NFC')
  return /^(did:|https?:|urn:|ipns:|ipfs:|ans:)/i.test(normal) ? normal : `engram:agent/${escapeIri(normal)}`
}

/** Escape what an identifier genuinely may not contain; invisible and direction-changing characters are never left raw. */
function escapeIri(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(
    /[\u0000-\u0020<>"{}|\\^`\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,
    c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))
}

/** Turn an escaped identifier segment back into the text a person typed. */
export function readableAgent(value: string): string {
  try { return decodeURIComponent(value) } catch { return value }
}

/** `escapeIri` for one path segment. */
function segment(value: string): string {
  return escapeIri(value.replace(/[%@/#?]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()))
}

/** One node per `@id`, where it first appeared. */
function uniqueNodes(graph: Node[]): Node[] {
  const byId = new Map<unknown, Node>()
  const out: Node[] = []
  for (const node of graph) {
    const seen = node['@id'] === undefined ? undefined : byId.get(node['@id'])
    if (!seen) {
      const copy = { ...node }
      byId.set(node['@id'], copy)
      out.push(copy)
      continue
    }
    const types = [...new Set([seen['@type'], node['@type']].flat().filter(t => t !== undefined))]
    Object.assign(seen, { ...node, ...seen }, types.length > 1 || Array.isArray(seen['@type']) ? { '@type': types } : {})
  }
  return out
}

interface AgentNodesResult {
  nodes: Node[]
  attributedTo?: string
  associatedWith?: string
  usedModel?: string
  onBehalfOf?: string
}

/** Build the agent nodes and relationships; a model prompt is recorded only by hash and its text is never stored. */
function agentNodes(engram: Pick<Engram, 'attribution'>): AgentNodesResult {
  const recorded = engram.attribution
  if (!recorded) return { nodes: [] }
  // Core is never read as a calling client: legacy runtime `plur-core` maps to tool `plur-core`.
  const readAttribution = recorded.runtime?.name === 'plur-core' && recorded.tool?.name !== 'plur-core'
    ? { ...recorded, runtime: undefined, tool: recorded.tool ?? recorded.runtime }
    : recorded
  const nodes: Node[] = []
  let attributedTo: string | undefined
  let associatedWith: string | undefined
  let usedModel: string | undefined
  let onBehalfOf: string | undefined

  if (readAttribution.asserted_by) {
    attributedTo = agentId(readAttribution.asserted_by)
    const node: Node = { '@id': attributedTo, '@type': 'prov:Agent' }
    if (readAttribution.asserted_by === 'unidentified') {
      node['engram:identityKnown'] = false
      node['engram:note'] = 'No identity was configured when this was written.'
    }
    nodes.push(node)
  }

  // A tool given alone is never recorded as the runtime or typed as an AI agent.
  const softwareId = (name: string, version?: string) =>
    `engram:agent/software/${segment(name)}${version ? `@${segment(version)}` : ''}`

  if (readAttribution.runtime) {
    associatedWith = softwareId(readAttribution.runtime.name, readAttribution.runtime.version)
    const node: Node = {
      '@id': associatedWith,
      '@type': ['prov:SoftwareAgent'],
      'engram:runtimeName': readAttribution.runtime.name,
    }
    if (readAttribution.runtime.version) node['engram:runtimeVersion'] = readAttribution.runtime.version
    if (readAttribution.on_behalf_of) node['prov:actedOnBehalfOf'] = { '@id': agentId(readAttribution.on_behalf_of) }
    nodes.push(node)
  }

  if (readAttribution.tool) {
    const id = softwareId(readAttribution.tool.name, readAttribution.tool.version)
    const node: Node = { '@id': id, '@type': ['prov:SoftwareAgent', 'pa:AgentTool'], 'engram:toolName': readAttribution.tool.name }
    if (readAttribution.tool.version) node['engram:toolVersion'] = readAttribution.tool.version
    if (readAttribution.on_behalf_of) node['prov:actedOnBehalfOf'] = { '@id': agentId(readAttribution.on_behalf_of) }
    nodes.push(node)
    if (!associatedWith) associatedWith = id
  }

  if (readAttribution.on_behalf_of && !readAttribution.runtime && !readAttribution.tool) {
    nodes.push({ '@id': agentId(readAttribution.on_behalf_of), '@type': 'prov:Agent' })
    onBehalfOf = agentId(readAttribution.on_behalf_of)
  } else if (readAttribution.on_behalf_of) {
    onBehalfOf = agentId(readAttribution.on_behalf_of)
  }

  if (readAttribution.model) {
    const id = `engram:model/${escapeIri(readAttribution.model.name)}`
    const node: Node = { '@id': id, '@type': ['prov:SoftwareAgent', 'pa:AIModel'], 'engram:modelName': readAttribution.model.name }
    if (readAttribution.model.prompt_sha256) node['engram:promptHash'] = `sha256:${readAttribution.model.prompt_sha256}`
    if (readAttribution.model.prompt_id) node['engram:promptId'] = readAttribution.model.prompt_id
    if (readAttribution.model.prompt_version) node['engram:promptVersion'] = readAttribution.model.prompt_version
    nodes.push(node)
    usedModel = id
  }

  return { nodes, attributedTo, associatedWith, usedModel, onBehalfOf }
}

function attachLicenceAndPack(
  engram: Engram,
  thing: Node,
  graph: Node[],
  options: ProvenanceOptions,
): void {
  // A record never presents an unchosen licence as a recorded decision.
  const chosenLicence = engram.provenance?.license
  const licenceSource: LicenseSource =
    chosenLicence ? 'chosen'
      : options.packLicense ? 'inheritedFromPack'
      : options.configuredLicense ? 'configuredDefault'
      : 'schemaDefault'
  const licence = chosenLicence ?? options.packLicense ?? options.configuredLicense ?? 'cc-by-sa-4.0'
  const withheld = isWithheld(engram, options.remoteBacked === true)
  const policy = licencePolicy(licence, withheld)
  thing['engram:license'] = licence
  thing['engram:licenseSource'] = licenceSource
  if (!wasDecided(licenceSource)) thing['engram:licenseIsDefault'] = true
  const sourceNote = LICENSE_SOURCE_NOTE[licenceSource]
  if (sourceNote) thing['engram:licenseSourceNote'] = sourceNote

  if (options.packId) {
    const packNodeId = `engram:pack/${options.packId}`
    thing['engram:memberOf'] = { '@id': packNodeId }
    if (licenceSource === 'inheritedFromPack') thing['engram:licenseInheritedFrom'] = { '@id': packNodeId }
    const packStub: Node = { '@id': packNodeId, '@type': ['prov:Entity', 'engram:Pack'] }
    if (options.packLicense) {
      packStub['engram:license'] = options.packLicense
      const packPolicy = licencePolicy(options.packLicense)
      if (packPolicy) packStub['odrl:hasPolicy'] = packPolicy
    }
    graph.push(packStub)
  }
  thing['engram:maySharePlainly'] = !withheld
  if (policy) thing['odrl:hasPolicy'] = policy
}

function attachEngramRelations(
  engram: Engram,
  thing: Node,
  bundle: Node,
  portable: boolean,
  members: Set<string> | undefined,
): void {
  const resolvable = (refId: string) => !portable || !members || members.has(refId)
  let dropped = 0
  const keep = (ids: string[]) => {
    const kept = ids.filter(resolvable)
    dropped += ids.length - kept.length
    return kept
  }
  const derivedFrom = engram.derived_from
  if (derivedFrom && keep([derivedFrom]).length) thing['prov:wasDerivedFrom'] = { '@id': `engram:${derivedFrom}` }
  const supersedes = keep(engram.relations?.supersedes ?? [])
  const supersededBy = keep(engram.relations?.superseded_by ?? [])
  if (supersededBy.length) thing['engram:supersededBy'] = supersededBy.map(s => ({ '@id': `engram:${s}` }))
  if (supersedes.length) thing['prov:wasRevisionOf'] = supersedes.map(s => ({ '@id': `engram:${s}` }))
  if (dropped > 0) thing['engram:unresolvableReferencesOmitted'] = dropped
  const kept = (derivedFrom && resolvable(derivedFrom) ? 1 : 0) + supersedes.length + supersededBy.length
  bundle['engram:recordIsSelfContained'] = portable && (members ? true : kept === 0)
}

function appendHistoryActivities(
  id: string,
  events: HistoryEvent[],
  thing: Node,
  agents: AgentNodesResult,
  portable: boolean,
  graph: Node[],
): void {
  for (const ev of events) {
    const cls = ACTIVITY_OF[ev.event]
    if (!cls) continue
    const isInjection = ev.event === 'co_injection'
    const actId = isInjection ? `engram:act/${ev.engram_id}` : `engram:act/${id}-${ev.event}`
    const act: Node = {
      '@id': actId,
      '@type': ['prov:Activity', cls],
      'prov:startedAtTime': instant(ev.timestamp),
      'prov:endedAtTime': instant(ev.timestamp),
    }
    if (ev.event === 'engram_created') act['prov:generated'] = { '@id': `engram:${id}` }
    if (ev.event === 'engram_retired') {
      thing['prov:wasInvalidatedBy'] = { '@id': actId }
      thing['prov:invalidatedAtTime'] = instant(ev.timestamp)
    }
    if (ev.reason) act['engram:reason'] = ev.reason
    else if (typeof ev.data?.reason === 'string') act['engram:reason'] = ev.data.reason

    if (isInjection) {
      const ids = (ev.data?.ids as string[] | undefined) ?? []
      act['prov:used'] = portable ? { '@id': `engram:${id}` } : ids.map(i => ({ '@id': `engram:${i}` }))
      act['engram:usedAlongsideCount'] = Math.max(0, ids.length - 1)
      if (typeof ev.data?.query_hash === 'string') act['engram:queryHash'] = ev.data.query_hash
      if (!portable && typeof ev.data?.session_id === 'string') {
        act['engram:session'] = `engram:session/${ev.data.session_id}`
      }
    }

    // Each event is always attributed to whoever caused it, not to the original author.
    const eventAgents = ev.actor ? agentNodes({ attribution: ev.actor }) : undefined
    const associated = eventAgents?.associatedWith ?? agents.associatedWith
    if (associated) act['prov:wasAssociatedWith'] = { '@id': associated }
    if (eventAgents?.attributedTo) act['engram:causedBy'] = { '@id': eventAgents.attributedTo }
    if (eventAgents?.nodes.length) graph.push(...eventAgents.nodes)
    graph.push(act)
  }
}

/** Build a provenance record for one engram. */
export function buildProvenanceRecord(
  engram: Engram,
  events: HistoryEvent[] = [],
  options: ProvenanceOptions = {},
): Node {
  const { mode = 'portable', includeStatement = false, now = new Date().toISOString(), domain } = options
  const portable = mode === 'portable'
  if (domain) assertDomainFields(domain)
  const id = engram.id
  const graph: Node[] = []

  const bundle: Node = {
    '@id': `engram:record/${id}`,
    '@type': ['prov:Bundle', 'prov:Entity'],
    'prov:generatedAtTime': instant(now),
    'engram:describes': { '@id': `engram:${id}` },
    'engram:recordIsSelfContained': portable,
  }
  const stamps = events.map(e => e.timestamp).filter(t => typeof t === 'string').sort()
  bundle['engram:historyEvents'] = events.length
  if (stamps.length) bundle['engram:historyThrough'] = stamps[stamps.length - 1].slice(0, 7)
  graph.push(bundle)

  const agents = agentNodes(engram)
  const thing: Node = {
    '@id': `engram:${id}`,
    '@type': ['prov:Entity', 'engram:Engram'],
    'engram:engramType': engram.type,
    'engram:scope': engram.scope,
    'engram:status': engram.status,
  }
  if (engram.commitment) thing['engram:commitment'] = engram.commitment
  if (engram.visibility) thing['engram:visibility'] = engram.visibility
  if (engram.content_hash) thing['engram:contentHash'] = `sha256:${engram.content_hash}`
  if (engram.claim_class) thing['engram:claimClass'] = engram.claim_class
  const born = bornAt(engram)
  if (born) thing['prov:generatedAtTime'] = instant(born)
  if (includeStatement) thing['prov:value'] = engram.statement
  if (engram.tags?.length) thing['engram:tags'] = engram.tags
  if (engram.temporal?.valid_until) thing['engram:validUntil'] = engram.temporal.valid_until
  if (engram.source?.startsWith('http')) thing['prov:hadPrimarySource'] = { '@id': engram.source }
  else if (engram.source) thing['engram:sourceNote'] = engram.source

  attachLicenceAndPack(engram, thing, graph, options)
  if (agents.attributedTo) thing['prov:wasAttributedTo'] = { '@id': agents.attributedTo }
  if (agents.usedModel) thing['engram:usedModel'] = { '@id': agents.usedModel }
  attachEngramRelations(engram, thing, bundle, portable, options.members)
  graph.push(thing)

  appendHistoryActivities(id, events, thing, agents, portable, graph)

  if (domain) Object.assign(thing, domain.attributes)
  graph.push(...agents.nodes)
  const context = domain ? { ...CONTEXT, ...domain.namespaces } : CONTEXT
  return { '@context': context, '@graph': uniqueNodes(graph) }
}

/** Serialize a record as JSON-LD text. */
export function serializeProvenanceRecord(record: Node, pretty = true): string {
  return JSON.stringify(record, null, pretty ? 2 : 0) + (pretty ? '\n' : '')
}

// --- Packs -----------------------------------------------------------------

export interface PackProvenanceInput {
  name: string
  version: string
  creator?: string
  /** Licence in the pack's own manifest, governing the pack as a collection. */
  license?: string
  /** Pack's integrity hash, as written to its INTEGRITY file. */
  integrity?: string
  /** When the pack was assembled. Defaults to now. */
  assembledAt?: string
}

/** Build a self-contained provenance record for a whole pack; states the pack licence and never lets pack and member licences override each other. */
export function buildPackProvenanceRecord(
  pack: PackProvenanceInput,
  engrams: Engram[],
  options: ProvenanceOptions = {},
): Node {
  const { now = new Date().toISOString(), domain } = options
  if (domain) assertDomainFields(domain)

  const assembledAt = pack.assembledAt ?? now
  const packId = `engram:pack/${pack.name}@${pack.version}`
  const assemblyId = `engram:act/assemble-${pack.name}-${pack.version}`
  const graph: Node[] = []

  graph.push({
    '@id': `engram:record/pack/${pack.name}@${pack.version}`,
    '@type': ['prov:Bundle', 'prov:Entity'],
    'prov:generatedAtTime': instant(now),
    'engram:describes': { '@id': packId },
    'engram:recordIsSelfContained': true,
    // Always zero: the history log never travels with a pack.
    'engram:historyEvents': 0,
  })

  const byClaim: Record<string, number> = {}
  const licences = new Set<string>()
  let licensed = 0
  let defaulted = 0
  const dates: string[] = []
  for (const e of engrams) {
    const claim = e.claim_class ?? 'unstated'
    byClaim[claim] = (byClaim[claim] ?? 0) + 1
    const lic = e.provenance?.license
    if (lic) { licences.add(lic); licensed++ }
    else defaulted++
    const born = bornAt(e)
    if (born) dates.push(born)
  }
  dates.sort()

  const packNode: Node = {
    '@id': packId,
    '@type': ['prov:Entity', 'prov:Collection', 'engram:Pack'],
    'engram:packName': pack.name,
    'engram:packVersion': pack.version,
    'prov:generatedAtTime': instant(assembledAt),
    'prov:wasGeneratedBy': { '@id': assemblyId },
    'prov:hadMember': engrams.map(e => ({ '@id': `engram:${e.id}` })),
    'engram:engramCount': engrams.length,
    'engram:claimClassCounts': byClaim,
    'engram:licenseChosenCount': licensed,
    'engram:licenseDefaultedCount': defaulted,
    'engram:licensesChosen': [...licences].sort(),
  }

  if (pack.license) {
    packNode['engram:license'] = pack.license
    const packPolicy = licencePolicy(pack.license)
    if (packPolicy) packNode['odrl:hasPolicy'] = packPolicy
    const strictest = [...licences].filter(l => l !== pack.license)
    if (strictest.length || defaulted > 0) {
      packNode['engram:memberLicensesDiffer'] = true
      packNode['engram:note'] =
        'This licence covers the pack as a collection. The engrams inside carry '
        + 'their own licences, which are not all the same as this one, and a reuser '
        + 'has to satisfy both. Neither overrides the other.'
    }
  }
  if (dates.length) {
    packNode['engram:earliestEngram'] = dates[0]
    packNode['engram:latestEngram'] = dates[dates.length - 1]
  }
  if (pack.integrity) packNode['engram:packIntegrity'] = pack.integrity
  if (domain) Object.assign(packNode, domain.attributes)
  graph.push(packNode)

  const assembly: Node = {
    '@id': assemblyId,
    '@type': ['prov:Activity', 'engram:AssemblePack'],
    'prov:startedAtTime': instant(assembledAt),
    'prov:endedAtTime': instant(assembledAt),
    'prov:generated': { '@id': packId },
  }
  if (pack.creator) {
    const creatorId = agentId(pack.creator)
    assembly['prov:wasAssociatedWith'] = { '@id': creatorId }
    packNode['prov:wasAttributedTo'] = { '@id': creatorId }
    graph.push({ '@id': creatorId, '@type': 'prov:Agent' })
  }
  graph.push(assembly)

  for (const e of engrams) {
    const member: Node = {
      '@id': `engram:${e.id}`,
      '@type': ['prov:Entity', 'engram:Engram'],
      'engram:engramType': e.type,
    }
    if (e.claim_class) member['engram:claimClass'] = e.claim_class
    if (e.content_hash) member['engram:contentHash'] = `sha256:${e.content_hash}`
    graph.push(member)
  }

  const context = domain ? { ...CONTEXT, ...domain.namespaces } : CONTEXT
  return { '@context': context, '@graph': uniqueNodes(graph) }
}
