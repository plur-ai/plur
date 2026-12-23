import { withoutExtensionSlots } from '../extensions/slots.js'
import * as fs from 'fs'
import yaml from 'js-yaml'
import * as path from 'path'
import { userStructuredData } from '../content-fields.js'
import { buildPackProvenanceRecord, buildProvenanceRecord, serializeProvenanceRecord } from '../provenance.js'
import type { Engram } from '../schemas/engram.js'
import { computePackIntegrity } from './integrity.js'
import { primaryReplacements } from '../inject.js'
import { compileServe, type RefuseReason, type ServableEngram, type ServeContext } from '../serve-rule.js'
import { isBlockingPrivacyIssue, type PrivacyScanResult, sanitizePackEngrams, scanPrivacy } from './privacy.js'


// --- Export ---

export interface ExportOptions {
  /** Write provenance records alongside the pack (on by default; independent of `provenance.generate`, default `never`). */
  provenance?: boolean
  name: string
  version: string
  description?: string
  creator?: string
  /** Collection licence (required unless `provenance.default_license` is configured; `'unlicensed'` accepted). */
  license?: string
  domain?: string
  scope?: string
  tags?: string[]
}


export function deriveMatchTerms(engrams: Engram[]): string[] {
  // Collect all tags and domains, deduplicate, return top terms
  const termCounts = new Map<string, number>()

  for (const e of engrams) {
    // Tags
    if (e.tags) {
      for (const t of e.tags) {
        termCounts.set(t, (termCounts.get(t) || 0) + 1)
      }
    }
    // Domain parts
    if (e.domain) {
      for (const part of e.domain.split('.')) {
        if (part.length > 2) {
          termCounts.set(part, (termCounts.get(part) || 0) + 1)
        }
      }
    }
    // Type
    if (e.type) {
      termCounts.set(e.type, (termCounts.get(e.type) || 0) + 1)
    }
  }

  // Return terms that appear in 2+ engrams, sorted by frequency
  return [...termCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([term]) => term)
}


export interface ExportResult {
  /** Provenance files written, relative to the pack directory. Empty when off. */
  provenance_files?: string[]
  path: string
  engram_count: number
  privacy: PrivacyScanResult
  /** Memories left out because the serving rule does not let them be exported (waiting for review, replaced, forgotten, expired). */
  not_served?: Array<{ engram_id: string; reason: RefuseReason }>
  match_terms: string[]
  integrity: string
}


/** Refuses pack names that escape the output directory or are illegal directory/provenance identifiers (never rewrites). */
export function assertSafePackName(name: string): void {
  if (!name || !name.trim()) {
    throw new Error('A pack needs a name.')
  }
  if (name !== name.trim()) {
    throw new Error(`Pack name "${name}" starts or ends with a space.`)
  }
  if (/[/\\]/.test(name) || name === '.' || name === '..' || name.startsWith('.')) {
    throw new Error(
      `Pack name "${name}" is not usable as a directory name. `
      + 'It must not contain "/" or "\\", and must not start with ".". '
      + 'The name becomes a folder under the output directory, so a name like '
      + '"../thing" would write outside it.',
    )
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f]/.test(name)) {
    throw new Error(`Pack name "${name}" contains control characters.`)
  }
}


const SESSION_KEY = /^_*(?:[a-z]+[_-]?)?sessions?(?:[_-]?(?:id|ids|key|uuid|ref))?$/i

/** `value` without keys that name a session and `session:…` values, at any depth; undefined when nothing is left. */
function withoutSessions(value: unknown): unknown {
  if (typeof value === 'string') return /^\s*session:/i.test(value) ? undefined : value
  if (Array.isArray(value)) return value.map(withoutSessions).filter(v => v !== undefined)
  if (value === null || typeof value !== 'object') return value
  const kept = Object.entries(value).filter(([k]) => !SESSION_KEY.test(k)).map(([k, v]) => [k, withoutSessions(v)] as const).filter(([, v]) => v !== undefined)
  return kept.length > 0 || Object.keys(value).length === 0 ? Object.fromEntries(kept) : undefined
}

function selectExportableEngrams(
  engrams: Engram[],
  manifest: ExportOptions,
  extensionNames: ReadonlySet<string> | undefined,
  nowMs: number,
  kept: Pick<ServeContext, 'suppressed'>,
): { engrams: Engram[]; notServed: NonNullable<ExportResult['not_served']> } {
  const own = engrams.filter(e => !(e as { _pack?: unknown })._pack && !e.pack && e.scope !== 'local'
    && ((e as { _fromRemoteStore?: boolean })._fromRemoteStore !== true || e.scope === manifest.scope))
  if (engrams.length > 0 && own.length === 0) {
    throw new Error('Nothing to export: these memories are from installed packs, a team server whose scope was not named, or the scope local.')
  }
  const stripped = own.map(e => withoutExtensionSlots(e, extensionNames))
  const replacements = primaryReplacements(stripped)
  const decide = compileServe({
    purpose: 'export',
    nowMs,
    context: {
      ...kept,
      resolve: id => ({ id, scope: 'global', status: 'active' }) as ServableEngram,
      replacedBy: id => {
        const ids = replacements.get(id)
        return ids && { ids, why: 'superseded' }
      },
    },
  })
  const notServed: NonNullable<ExportResult['not_served']> = []
  const allowed = stripped.filter(e => {
    const decision = decide(e as ServableEngram)
    if (!decision.serve) notServed.push({ engram_id: e.id, reason: decision.reason })
    return decision.serve
  })
  return { engrams: allowed, notServed }
}

function stripEngramForExport(e: Engram): Engram {
  const cleaned = { ...e }
  if (cleaned.relations) {
    cleaned.relations = {
      ...cleaned.relations,
      conflicts: [],
      related: [],
      supersedes: [],
      superseded_by: [],
    }
  }
  if (cleaned.associations) cleaned.associations = []
  cleaned.derived_from = null
  cleaned.episode_ids = []
  if (cleaned.sources?.length) {
    cleaned.sources = cleaned.sources.map(s => ({ ...s, session_id: null }))
  }
  if (cleaned.provenance) {
    const { origin, license } = cleaned.provenance
    cleaned.provenance = {
      origin: typeof origin === 'string' && !origin.startsWith('session:') ? origin : 'direct',
      chain: [],
      signature: null,
      ...(license !== undefined ? { license } : {}),
    } as NonNullable<Engram['provenance']>
  }
  if (/^\s*session:/i.test(cleaned.source ?? '')) delete cleaned.source
  const userSd = withoutSessions(userStructuredData(cleaned.structured_data))
  if (userSd === undefined) delete (cleaned as { structured_data?: unknown }).structured_data
  else cleaned.structured_data = userSd as Record<string, unknown>
  if (cleaned.knowledge_anchors) cleaned.knowledge_anchors = []
  if (cleaned.activation) {
    cleaned.activation = {
      ...cleaned.activation,
      frequency: 0,
      retrieval_strength: 0.7,
    }
  }
  if (cleaned.feedback_signals) {
    cleaned.feedback_signals = { positive: 0, negative: 0, neutral: 0 }
  }
  return cleaned
}

function writePackProvenanceFiles(
  outputDir: string,
  manifest: ExportOptions,
  packLicense: string,
  integrity: string,
  safeEngrams: Engram[],
  exportEngrams: Engram[],
): string[] {
  const provenanceFiles: string[] = []
  const provDir = path.join(outputDir, 'provenance')
  fs.mkdirSync(provDir, { recursive: true })

  const packRecord = buildPackProvenanceRecord(
    {
      name: manifest.name,
      version: manifest.version,
      creator: manifest.creator,
      license: packLicense,
      integrity,
    },
    exportEngrams,
  )
  fs.writeFileSync(path.join(provDir, 'pack.jsonld'), serializeProvenanceRecord(packRecord))
  provenanceFiles.push(path.join('provenance', 'pack.jsonld'))

  const members = new Set(safeEngrams.map(e => e.id))
  for (const [i, engram] of exportEngrams.entries()) {
    const { relations, derived_from, provenance } = safeEngrams[i]!
    const record = buildProvenanceRecord({ ...engram, relations, derived_from, provenance }, [], {
      mode: 'portable',
      members,
      packLicense,
      packId: `${manifest.name}@${manifest.version}`,
    })
    const file = path.join('provenance', `${engram.id}.jsonld`)
    fs.writeFileSync(path.join(outputDir, file), serializeProvenanceRecord(record))
    provenanceFiles.push(file)
  }
  return provenanceFiles
}

export function exportPack(
  engrams: Engram[],
  outputDir: string,
  manifest: ExportOptions,
  /** User's `provenance.default_license` config value, if set. */
  configuredLicense?: string,
  /** The extensions this PLUR home has known: their slots on a memory stay out of the pack. */
  extensionNames?: ReadonlySet<string>,
  /** The instant validity dates are judged at, epoch ms. */
  nowMs: number = Date.now(),
  /** What the store this pack leaves from keeps out of everything it gives. */
  kept: Pick<ServeContext, 'suppressed'> = {},
): ExportResult {
  assertSafePackName(manifest.name)

  // Export refuses to run without an explicit or configured licence (never falls back to the schema default).
  const packLicense = manifest.license ?? configuredLicense
  if (!packLicense) {
    // Check emptiness before licence so empty-source errors keep their precedence.
    selectExportableEngrams(engrams, manifest, extensionNames, nowMs, kept)
    throw new Error(
      'A pack needs a licence before it can be exported.\n\n'
      + 'This is the one thing export will not decide for you: a pack is going to a stranger, '
      + 'and leaving it blank does not leave it blank — the schema fills in cc-by-sa-4.0, a '
      + 'share-alike grant nobody chose.\n\n'
      + 'Pass one (for example cc-by-4.0, apache-2.0, cc0-1.0), or set '
      + 'provenance.default_license in your config to choose once and stop being asked. '
      + 'Use "unlicensed" to state plainly that you are granting nothing.',
    )
  }

  const { engrams: servable, notServed } = selectExportableEngrams(engrams, manifest, extensionNames, nowMs, kept)

  const allPrivacy = scanPrivacy(servable)
  const blockedIds = new Set(allPrivacy.issues.filter(isBlockingPrivacyIssue).map(i => i.engram_id))
  const safeEngrams = servable.filter(e => !blockedIds.has(e.id))
  const matchTerms = deriveMatchTerms(safeEngrams)

  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true })

  // `metadata.provenance` is written before hashing so it cannot be altered without breaking INTEGRITY.
  const shipsProvenance = manifest.provenance !== false
  const frontmatter = yaml.dump({
    name: manifest.name,
    description: manifest.description,
    creator: manifest.creator,
    // Always present: export refuses to run without a chosen licence (never the schema default).
    license: packLicense,
    ...(manifest.tags && manifest.tags.length > 0 ? { tags: manifest.tags } : {}),
    metadata: {
      version: String(manifest.version),
      injection_policy: 'on_match',
      match_terms: matchTerms,
      ...(manifest.domain ? { domain: manifest.domain } : {}),
      engram_count: safeEngrams.length,
      ...(shipsProvenance ? { provenance: true } : {}),
    },
  })
  fs.writeFileSync(
    path.join(outputDir, 'SKILL.md'),
    `---\n${frontmatter}---\n\n# ${manifest.name}\n\n${manifest.description || ''}\n`
  )

  // Strip store-local identifiers (session/episode ids) that cannot be resolved outside the original store.
  const exportEngrams = safeEngrams.map(stripEngramForExport)
  // Exported packs never carry a pinned flag or a locked commitment.
  const sanitizedExportEngrams = sanitizePackEngrams(exportEngrams).engrams
  const content = yaml.dump({ engrams: sanitizedExportEngrams }, { lineWidth: 120, noRefs: true, quotingType: '"' })
  fs.writeFileSync(path.join(outputDir, 'engrams.yaml'), content)

  const integrity = computePackIntegrity(outputDir)
  fs.writeFileSync(path.join(outputDir, 'INTEGRITY'), `${integrity}\n`)

  // Written after INTEGRITY; only engrams that passed the privacy scan appear (never ships refused engrams).
  // The records describe the rows as they are in engrams.yaml, so a lock does not travel in them either.
  const provenanceFiles = shipsProvenance
    ? writePackProvenanceFiles(outputDir, manifest, packLicense, integrity, safeEngrams, sanitizedExportEngrams)
    : []

  return {
    path: outputDir,
    engram_count: safeEngrams.length,
    privacy: allPrivacy,
    ...(notServed.length > 0 ? { not_served: notServed } : {}),
    match_terms: matchTerms,
    integrity,
    ...(shipsProvenance ? { provenance_files: provenanceFiles } : {}),
  }
}
