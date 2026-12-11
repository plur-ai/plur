import type { LicenseSource, Plur } from '@plur-ai/core'
import type { GlobalFlags } from '../../plur.js'
import { exit, outputJson, outputText, shouldOutputJson } from '../../output.js'

/**
 * The four ways a licence can be arrived at (provenance profile §8.4), worded
 * for previews so "configured", "decided" and "never chosen" stay distinct.
 * A `Map`, not an object literal, so an inherited key like `constructor` can
 * never render function source into the terminal, even if core's gate slipped.
 */
const LICENCE_SOURCE_WORDS = new Map<LicenseSource, string>([
  ['chosen', 'chosen for the engram itself'],
  ['inheritedFromPack', 'inherited from the pack, not chosen for the engram'],
  ['configuredDefault', "the author's configured default, chosen once in advance"],
  ['schemaDefault', 'the schema default nobody chose'],
])

type PackPreview = Awaited<ReturnType<Plur['previewPack']>>

function printPreviewOrigin(preview: PackPreview): void {
  // Where the contents came from, shown BEFORE anything is installed.
  // Deliberately no tick, no badge, no "verified" anywhere: nothing in a
  // pack is signed, so all of this is what the pack says about itself.
  outputText('')
  const integ = preview.integrity
  if (integ.status === 'ok') outputText('Integrity     matches the value the pack shipped')
  else if (integ.status === 'modified') outputText('Integrity     DOES NOT MATCH the value the pack shipped')
  else outputText('Integrity     the pack shipped no value to check against')
  outputText(`              ${integ.note}`)

  const prov = preview.provenance
  outputText('')
  if (!prov.present) {
    outputText('Origin: this pack does not say where its contents came from.')
    return
  }
  outputText('Origin (claimed by the pack, not verified):')
  outputText(`  Records        ${prov.record_count} of ${preview.engram_count} engram(s)`)
  outputText(prov.asserted_by.length ? `  Asserted by    ${prov.asserted_by.join(', ')}` : '  Asserted by    nobody named')
  for (const l of prov.licences) {
    const chose = l.chosen ? '' : ' (nobody chose this; it is the default)'
    outputText(`  Licence        ${l.name} — ${l.count} engram(s)${chose}`)
    if (l.sources.length) {
      outputText(`                 how: ${l.sources.map(src => LICENCE_SOURCE_WORDS.get(src) ?? '(unrecognised)').join('; ')}`)
    }
  }
  for (const n of prov.notes) outputText(`  • ${n}`)
  outputText('')
  outputText(`  ${prov.verification_note}`)
}

function printPreviewText(preview: PackPreview): void {
  outputText(`Pack: ${preview.manifest.name} v${preview.manifest.version}`)
  if (preview.manifest.creator) outputText(`Creator: ${preview.manifest.creator}`)
  if (preview.manifest.description) outputText(`Description: ${preview.manifest.description}`)
  outputText(`Engrams: ${preview.engram_count}`)
  outputText('')
  for (const e of preview.engrams) {
    const domain = e.domain ? ` [${e.domain}]` : ''
    const tags = e.tags.length > 0 ? ` {${e.tags.join(', ')}}` : ''
    outputText(`  ${e.id} (${e.type})${domain}${tags}`)
    outputText(`    ${e.statement}`)
  }
  if (!preview.security.clean) {
    outputText('')
    outputText('Security issues:')
    for (const issue of preview.security.issues) {
      outputText(`  ⚠ ${issue.engram_id}: ${issue.type} — ${issue.detail}`)
    }
  }
  if (preview.warnings.length > 0) {
    outputText('')
    outputText('Warnings:')
    for (const w of preview.warnings) outputText(`  ⚠ ${w}`)
  }
  printPreviewOrigin(preview)
}

export async function runPacksPreview(
  plur: Plur,
  source: string | undefined,
  wantsRecord: boolean,
  flags: GlobalFlags,
): Promise<void> {
  if (!source) {
    exit(1, 'Usage: plur packs preview <source> [--provenance]\n\n  --provenance  print the pack\'s full origin record, rather than a summary')
  }
  const preview = await plur.previewPack(source)
  // The full document is the deepest level and the largest by far. Give the
  // summary by default and the document only when somebody asks, so a routine
  // preview stays readable.
  if (shouldOutputJson(flags)) {
    outputJson(wantsRecord
      ? preview
      : { ...preview, provenance: { ...preview.provenance, pack_record: undefined } })
  } else if (wantsRecord) {
    outputText(JSON.stringify(preview.provenance.pack_record ?? { error: 'This pack carries no pack-level record.' }, null, 2))
  } else {
    printPreviewText(preview)
  }
}
