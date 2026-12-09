import * as fs from 'fs'
import * as path from 'path'
import { MAX_PACK_FILE_BYTES } from './download.js'
import { LICENSE_SOURCES, type LicenseSource } from '../provenance.js'
import type { Engram } from '../schemas/engram.js'

/** Pack-shipped provenance summary (unverified producer claims; never presented as verified). */
export interface PackProvenanceView {
  present: boolean
  record_count: number
  /** Existing record files that are malformed, missing `@graph`, or oversize (counted, not skipped). */
  unreadable_records: number
  /** `provenance/<id>.jsonld` files for engrams not shipped by this pack (counted by name, never opened). */
  orphan_records: number
  engrams_without_record: number
  /** Always false (packs are unsigned). */
  verified: boolean
  verification_note: string
  /** Distinct licences carried by engrams; `sources` is closed to `LICENSE_SOURCES` (unknown values never appear). */
  licences: Array<{ name: string; count: number; chosen: boolean; sources: LicenseSource[] }>
  attributed_count: number
  asserted_by: string[]
  pack_record?: unknown
  notes: string[]
}

/** Read and summarise a pack's `provenance/` directory against `declared` (`metadata.provenance`). */
export function readPackProvenance(
  packDir: string,
  engrams: Engram[],
  declared?: boolean,
): PackProvenanceView {
  const view: PackProvenanceView = {
    present: false,
    record_count: 0,
    unreadable_records: 0,
    orphan_records: 0,
    engrams_without_record: engrams.length,
    verified: false,
    verification_note:
      'Nothing here has been verified. Packs are not signed yet, so every '
      + 'statement below is what the pack says about itself. Treat it as a '
      + 'claim by whoever built the pack, and weigh it the way you weigh who '
      + 'gave you the pack.',
    licences: [],
    attributed_count: 0,
    asserted_by: [],
    notes: [],
  }

  const dir = path.join(packDir, 'provenance')
  if (!fs.existsSync(dir)) {
    view.notes.push(declared === true
      ? 'This pack DECLARES provenance in its manifest, and ships none. The records are missing, '
        + 'not merely absent — the pack was built to carry them. Treat the pack as damaged or altered '
        + 'and check where you got it from.'
      : 'This pack carries no provenance. That is not a fault — most packs do not — but nothing here says where its contents came from.')
    return view
  }
  view.present = true
  if (declared === false) {
    view.notes.push('This pack ships provenance records that its manifest does not declare. Nothing is wrong '
      + 'with the records, but the manifest and the contents disagree, and the manifest is the part covered '
      + 'by the integrity hash.')
  }

  // Sanitise untrusted filenames and validate plain-object JSON shape before reading.
  const readJson = (name: string): 'absent' | 'unreadable' | Record<string, unknown> => {
    const safe = name.replace(/[^A-Za-z0-9._-]/g, '_')
    const file = path.join(dir, safe)
    let stat: fs.Stats
    try { stat = fs.lstatSync(file) } catch { return 'absent' }
    // A link is refused at the pack boundary; here non-files or oversize files count as unreadable.
    if (!stat.isFile() || stat.size > MAX_PACK_FILE_BYTES) return 'unreadable'
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unreadable'
      return parsed as Record<string, unknown>
    } catch { return 'unreadable' }
  }
  const graphOf = (record: Record<string, unknown>): Array<Record<string, unknown>> | undefined => {
    const graph = record['@graph']
    if (!Array.isArray(graph)) return undefined
    return graph.filter((n): n is Record<string, unknown> => !!n && typeof n === 'object' && !Array.isArray(n))
  }
  const unreadable: string[] = []

  const packRead = readJson('pack.jsonld')
  const packRecord = typeof packRead === 'object' && graphOf(packRead) ? packRead : undefined
  if (packRecord) view.pack_record = packRecord
  else if (packRead !== 'absent') unreadable.push('pack.jsonld')

  const licences = new Map<string, { count: number; chosen: boolean; sources: LicenseSource[] }>()
  const parties = new Set<string>()
  let unrecognisedSources = 0

  // Count orphan `<id>.jsonld` files by filename only (never opened).
  const shipped = new Set(engrams.map(e => `${e.id}.jsonld`))
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name === 'pack.jsonld') continue
      // Only names matching the engram id character class count as records.
      if (!/^[A-Za-z0-9._-]+\.jsonld$/.test(entry.name)) continue
      if (!shipped.has(entry.name)) view.orphan_records++
    }
  } catch { /* unlistable directory reported below */ }

  // Iterate distinct ids so duplicate ids do not double-count a single `<id>.jsonld` file.
  const distinctIds = [...new Set(engrams.map(e => e.id))]
  for (const engramId of distinctIds) {
    const engram = engrams.find(e => e.id === engramId)!
    const name = `${engram.id}.jsonld`
    const record = readJson(name)
    if (record === 'absent') continue
    // One bad record must not abort reading the rest.
    try {
      const graph = record === 'unreadable' ? undefined : graphOf(record)
      if (!graph) { unreadable.push(name); continue }
      view.record_count++

      const subject = graph.find(n => n['@id'] === `engram:${engram.id}`)
      if (!subject) continue

      const licence = subject['engram:license']
      if (typeof licence === 'string') {
        const rawSource = subject['engram:licenseSource']
        // Closed set (profile §8.4): unknown values are counted and never passed through as typed values.
        const source = typeof rawSource === 'string' && LICENSE_SOURCES.has(rawSource as LicenseSource)
          ? rawSource as LicenseSource
          : undefined
        if (rawSource !== undefined && !source) unrecognisedSources++
        const chosen = source
          ? (source === 'chosen' || source === 'configuredDefault')
          : subject['engram:licenseIsDefault'] !== true
        const seen = licences.get(licence)
        // One engram that CHOSE a licence is enough to stop calling it defaulted.
        if (seen) {
          seen.count++
          seen.chosen = seen.chosen || chosen
          if (source && !seen.sources.includes(source)) seen.sources.push(source)
        } else {
          licences.set(licence, { count: 1, chosen, sources: source ? [source] : [] })
        }
      }

      const attributed = subject['prov:wasAttributedTo']
      const who = attributed && typeof attributed === 'object' ? (attributed as Record<string, unknown>)['@id'] : undefined
      if (typeof who === 'string') {
        const party = who.replace(/^engram:agent\//, '')
        if (party !== 'unidentified') { view.attributed_count++; parties.add(party) }
      }
    } catch {
      unreadable.push(name)
    }
  }

  view.unreadable_records = unreadable.length
  if (unreadable.length) {
    view.notes.push(
      `${unreadable.length} provenance record(s) could not be read (${unreadable.slice(0, 3).join(', ')}`
      + `${unreadable.length > 3 ? ', …' : ''}). A record that cannot be read says nothing, and a pack `
      + 'that ships one may have been damaged or altered — check where you got it from.',
    )
  }

  if (view.orphan_records > 0) {
    view.notes.push(
      `${view.orphan_records} provenance record(s) describe engrams this pack does not contain. `
      + 'That is the signature of a pack assembled from a larger set: the records were written '
      + 'about something you are not receiving.',
    )
  }
  if (unrecognisedSources > 0) {
    view.notes.push(
      `${unrecognisedSources} record(s) carry an engram:licenseSource value this reader does not recognise; `
      + 'the coarser engram:licenseIsDefault flag decided for them.',
    )
  }

  view.engrams_without_record = distinctIds.length - view.record_count
  if (!packRecord) {
    view.notes.push(view.record_count > 0
      ? 'There are records for individual engrams but none for the pack as a whole.'
      : 'The pack has a provenance directory but no readable records in it.')
  }
  view.asserted_by = [...parties].sort()
  view.licences = [...licences.entries()]
    .map(([name, v]) => ({ name, count: v.count, chosen: v.chosen, sources: v.sources.sort() }))
    .sort((a, b) => b.count - a.count)

  if (view.engrams_without_record > 0) {
    view.notes.push(`${view.engrams_without_record} of ${engrams.length} engram(s) have no record of their own.`)
  }
  if (view.record_count > 0 && view.attributed_count === 0) {
    view.notes.push('No engram names anybody answerable for it. The records say where things came from but not who put them there.')
  }
  const inherited = view.licences.filter(l => !l.chosen && l.sources.includes('inheritedFromPack'))
  if (inherited.length) {
    view.notes.push(`Licence "${inherited[0].name}" was granted by whoever assembled the pack, for the pack as a whole. It was not chosen for each memory.`)
  }
  // Nobody chose it: the schema's default, or a record that says only "default".
  const defaulted = view.licences.filter(l => !l.chosen && (l.sources.length === 0 || l.sources.includes('schemaDefault')))
  if (defaulted.length) {
    view.notes.push(
      `Licence "${defaulted[0].name}" was never chosen by the pack's author — it is the value engrams get when nobody sets one. `
      + 'Do not read it as the author granting you those terms.',
    )
  }
  return view
}
