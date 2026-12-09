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
  type?: string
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
  // This machine's own memories: no installed pack's, none in `local`, and a
  // team server's only when the caller named its scope.
  const own = engrams.filter(e => !(e as { _pack?: unknown })._pack && e.scope !== 'local'
    && ((e as { _fromRemoteStore?: boolean })._fromRemoteStore !== true || e.scope === manifest.scope))
  if (engrams.length > 0 && own.length === 0) throw new Error('Nothing to export: these memories are from installed packs, a team server whose scope was not named, or the scope local.')
  engrams = own
  // An extension's slot stays on this machine (EXT-10). Dropped first, so the
  // privacy scan judges what would really leave.
  engrams = engrams.map(e => withoutExtensionSlots(e, extensionNames))

  // Export refuses to run without an explicit or configured licence (never falls back to the schema default).
  const packLicense = manifest.license ?? configuredLicense
  if (!packLicense) {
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

  // What may be exported at all. A pack carries no replacement links, so a
  // replaced memory would arrive as current: one that has a link is left out
  // whether or not its replacement is in this pack.
  const replacements = primaryReplacements(engrams)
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
  engrams = engrams.filter(e => {
    const decision = decide(e as ServableEngram)
    if (!decision.serve) notServed.push({ engram_id: e.id, reason: decision.reason })
    return decision.serve
  })

  // Privacy scan: filter out problematic engrams
  const allPrivacy = scanPrivacy(engrams)

  // Exclude all blocking privacy findings (secrets, private, PII, prompt-injection); `names_people` is non-blocking.
  const blockedIds = new Set(allPrivacy.issues.filter(isBlockingPrivacyIssue).map(i => i.engram_id))
  const safeEngrams = engrams.filter(e => !blockedIds.has(e.id))

  const matchTerms = deriveMatchTerms(safeEngrams)

  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true })

  // `metadata.provenance` is written before hashing so the flag cannot be altered without breaking INTEGRITY (records themselves sit outside the hash).
  const shipsProvenance = manifest.provenance !== false
  const frontmatter = yaml.dump({
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    creator: manifest.creator,
    // Always present: export refuses to run without a chosen licence (never the schema default).
    license: packLicense,
    metadata: {
      injection_policy: 'on_match',
      match_terms: matchTerms,
      engram_count: safeEngrams.length,
      ...(shipsProvenance ? { provenance: true } : {}),
    },
  })
  fs.writeFileSync(
    path.join(outputDir, 'SKILL.md'),
    `---\n${frontmatter}---\n\n# ${manifest.name}\n\n${manifest.description || ''}\n`
  )

  // Strip internal references that are meaningless outside the original store
  const exportEngrams = safeEngrams.map(e => {
    const cleaned = { ...e }
    // Strip conflict references (internal cross-refs to other engrams)
    if (cleaned.relations) {
      cleaned.relations = {
        ...cleaned.relations,
        conflicts: [],
        related: [],
        // Supersedes edges are store-internal cross-refs too: a stale
        // edge in a foreign store could falsely suppress tension detection
        // between unrelated engrams on ID collision.
        supersedes: [],
        superseded_by: [],
      }
    }
    // Strip associations (co-access edges are store-specific)
    if (cleaned.associations) {
      cleaned.associations = []
    }
    // Strip store-local identifiers (profile §2.2) that cannot be resolved by recipients.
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
    // Strip PLUR bookkeeping keys and session references from `structured_data`/`source`.
    if (/^\s*session:/i.test(cleaned.source ?? '')) delete cleaned.source
    const userSd = withoutSessions(userStructuredData(cleaned.structured_data))
    if (userSd === undefined) delete (cleaned as { structured_data?: unknown }).structured_data
    else cleaned.structured_data = userSd as Record<string, unknown>
    // Strip knowledge_anchors (local file paths)
    if (cleaned.knowledge_anchors) {
      cleaned.knowledge_anchors = []
    }
    // Reset activation to fresh state (recipient builds their own usage)
    if (cleaned.activation) {
      cleaned.activation = {
        ...cleaned.activation,
        frequency: 0,
        retrieval_strength: 0.7,
      }
    }
    // Strip feedback_signals (recipient starts fresh)
    if (cleaned.feedback_signals) {
      cleaned.feedback_signals = { positive: 0, negative: 0, neutral: 0 }
    }
    // Strip host-overriding fields (`pinned`, `pinned_tier`, `pinned_priority`,
    // `locked` commitment) via the single shared clamp (`sanitizePackEngrams`).
    return cleaned
  })
  // Exported packs never carry a pinned flag or a locked commitment.
  const sanitizedExportEngrams = sanitizePackEngrams(exportEngrams).engrams

  // Write engrams
  const content = yaml.dump({ engrams: sanitizedExportEngrams }, { lineWidth: 120, noRefs: true, quotingType: '"' })
  fs.writeFileSync(path.join(outputDir, 'engrams.yaml'), content)

  // Compute and write integrity hash
  const integrity = computePackIntegrity(outputDir)
  fs.writeFileSync(path.join(outputDir, 'INTEGRITY'), `${integrity}\n`)

  // Written after INTEGRITY so pack.jsonld commits to the pack hash; only engrams that passed privacy scan appear (never ships refused engrams).
  const provenanceFiles: string[] = []
  if (shipsProvenance) {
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
      // Portable record: keeps only in-pack references (from pre-strip `safeEngrams`) and inherits `packLicense` when unset.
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
  }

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
