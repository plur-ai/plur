import * as fs from 'fs'
import * as path from 'path'
import { MAX_PACK_FILE_BYTES } from './download.js'
import { LICENSE_SOURCES, type LicenseSource } from '../provenance.js'
import type { Engram } from '../schemas/engram.js'

/**
 * Reading and summarising pack-shipped provenance records (split from packs.ts).
 */

/**
 * What a pack claims about the origin of its contents, read BEFORE installing:
 * an indicator, then a summary, then the full document, each optional.
 * **These are claims, not proof.** Nothing in a pack is signed, so the reader is told
 * nobody has checked it — never show a reassuring tick on an unverified record.
 */
export interface PackProvenanceView {
  /** Does the pack carry provenance at all? */
  present: boolean
  /** Records found, and how many engrams they cover. */
  record_count: number
  /**
   * Record files that exist but could not be read as a provenance record:
   * malformed JSON, a document with no `@graph` array, one too large to read.
   * Counted rather than skipped: a record that promised to say where an
   * engram came from and cannot be read is a finding, not an absence.
   */
  unreadable_records: number
  /**
   * Records under `provenance/` whose file name is not the id of any engram the
   * pack ships (profile §5.4.2). A record about something the recipient is not
   * receiving is the signature of a pack assembled from a larger set, and it
   * MUST be reported rather than skipped. Counted by name, never opened: what
   * such a file says is about an engram that is not here.
   */
  orphan_records: number
  /** Engrams in the pack with no record of their own. */
  engrams_without_record: number
  /** Has any of this been cryptographically verified? Always false for now. */
  verified: boolean
  /** Why `verified` is false, in words a reader can act on. */
  verification_note: string
  /**
   * Distinct licences the pack's engrams carry, most common first. `chosen`: did anybody
   * decide this. `sources`: the four-state `engram:licenseSource` values seen (empty when
   * absent). Closed set (profile §8.4): values outside `LICENSE_SOURCES` never appear here,
   * so a stranger's free text is never surfaced as a typed fact.
   */
  licences: Array<{ name: string; count: number; chosen: boolean; sources: LicenseSource[] }>
  /** Engrams naming somebody answerable, out of those with a record. */
  attributed_count: number
  /** Distinct parties named as having asserted something. */
  asserted_by: string[]
  /** The pack-level record, if one is present. */
  pack_record?: unknown
  /** Anything a reader should weigh before installing. */
  notes: string[]
}

/**
 * Read the provenance a pack ships, without judging whether to believe it.
 *
 * `declared` is what the manifest claims in `metadata.provenance`. It is checked
 * against what is actually on disk rather than trusted: the flag is covered by
 * the pack's integrity hash, but the records it points at are not, so a pack can
 * declare provenance and ship none (corruption, a broken build, or somebody
 * stripping the directory after the fact). Saying so is the whole value of
 * having the flag; silently reporting "no provenance" for a pack that promised
 * some would hide exactly the case worth seeing.
 */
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

  // The identifier comes from a file a stranger wrote. The schema constrains it
  // to ^(ENG|ABS|META)-[A-Za-z0-9-]+$ and quarantines anything else before it
  // gets here, so an id cannot climb out of this directory. Sanitise anyway:
  // this builds a filesystem path from untrusted input, and if that validation
  // is ever loosened or another caller skips it, the cost of being wrong is an
  // arbitrary file read.
  //
  // Every value read below comes from a stranger's file, so nothing about its
  // SHAPE is assumed either: a record is a plain object with an array `@graph`,
  // and anything else (`{"@graph": {}}`, `{"@graph": [null]}`) is counted as
  // unreadable rather than crashing preview or install.
  const readJson = (name: string): 'absent' | 'unreadable' | Record<string, unknown> => {
    const safe = name.replace(/[^A-Za-z0-9._-]/g, '_')
    const file = path.join(dir, safe)
    let stat: fs.Stats
    try { stat = fs.lstatSync(file) } catch { return 'absent' }
    // A link is refused at the pack boundary; here it is simply not a record.
    if (!stat.isFile() || stat.size > MAX_PACK_FILE_BYTES) return 'unreadable'
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unreadable'
      return parsed as Record<string, unknown>
    } catch { return 'unreadable' }
  }
  /** The nodes of a record's graph: only the plain objects, or none at all. */
  const graphOf = (record: Record<string, unknown>): Array<Record<string, unknown>> | undefined => {
    const graph = record['@graph']
    if (!Array.isArray(graph)) return undefined
    return graph.filter((n): n is Record<string, unknown> => !!n && typeof n === 'object' && !Array.isArray(n))
  }
  const unreadable: string[] = []

  // The pack record is handed back verbatim, so its shape is checked the same
  // way: an object with an array graph, or it is unreadable.
  const packRead = readJson('pack.jsonld')
  const packRecord = typeof packRead === 'object' && graphOf(packRead) ? packRead : undefined
  if (packRecord) view.pack_record = packRecord
  else if (packRead !== 'absent') unreadable.push('pack.jsonld')

  const licences = new Map<string, { count: number; chosen: boolean; sources: LicenseSource[] }>()
  const parties = new Set<string>()
  let unrecognisedSources = 0

  // Records that name an engram the pack does not ship (profile §5.4.2). The
  // loop below opens a record per engram, so a record about anything else would
  // never be opened at all. Counted from the directory listing by NAME only: a
  // file called `<id>.jsonld` claims to be about `<id>`, and if `<id>` is not
  // in the pack, that claim is the finding. Its contents are not read.
  const shipped = new Set(engrams.map(e => `${e.id}.jsonld`))
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name === 'pack.jsonld') continue
      // A name outside this class is not a record, so it is neither an orphan
      // nor read, which makes it invisible in the report. That is only safe
      // while the engram id grammar (§3.3) cannot produce such a name; if ids
      // ever admit a character outside `[A-Za-z0-9._-]`, this line starts
      // hiding real records and must widen with it.
      if (!/^[A-Za-z0-9._-]+\.jsonld$/.test(entry.name)) continue
      if (!shipped.has(entry.name)) view.orphan_records++
    }
  } catch { /* an unlistable directory is reported below as one with no readable records */ }

  // By DISTINCT id, not per engram. A record is found by name (`<id>.jsonld`),
  // so two engrams sharing an id name one file; reading it once per engram
  // would count the same file twice and could drive `engrams_without_record`
  // (a subtraction below) to zero or negative. §5.6.5 asks how many records
  // were present; a file is one record however many engrams point at it.
  const distinctIds = [...new Set(engrams.map(e => e.id))]
  for (const engramId of distinctIds) {
    const engram = engrams.find(e => e.id === engramId)!
    const name = `${engram.id}.jsonld`
    const record = readJson(name)
    if (record === 'absent') continue
    // One bad record must not abort the reading of the rest: the per-record
    // body is fenced so a crafted file counts as unreadable and nothing more.
    try {
      const graph = record === 'unreadable' ? undefined : graphOf(record)
      if (!graph) { unreadable.push(name); continue }
      view.record_count++

      const subject = graph.find(n => n['@id'] === `engram:${engram.id}`)
      if (!subject) continue

      const licence = subject['engram:license']
      if (typeof licence === 'string') {
        // Read the four-state `engram:licenseSource` (chosen, pack-inherited, configured
        // default, schema default), not the boolean: the last two are different facts that
        // `engram:licenseIsDefault` collapses. Falls back to the boolean when absent.
        // Guarded: the record is a stranger's file, so unknown values are not passed through.
        const rawSource = subject['engram:licenseSource']
        // Closed set, not merely a string (profile §8.4). A string outside the
        // four values is a stranger's free text; it is counted, reported, and
        // then treated exactly like a missing field, so the coarser boolean
        // decides — never passed through to a typed surface.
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

  // Against DISTINCT ids, for the same reason the loop above runs over them:
  // records are named by id, so a pack shipping two engrams under one id has
  // one id that either has a record or does not. Subtracting from
  // `engrams.length` could go negative, which is not a count of anything.
  view.engrams_without_record = distinctIds.length - view.record_count
  // Said here, not above, because it depends on how many per-engram records
  // turned up.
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
