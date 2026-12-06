import type { Engram } from '../schemas/engram.js'
import { EMAIL_RE, scanRecord, type RecordFinding } from '../secrets.js'
import { effectiveVisibility } from '../visibility.js'


export interface PrivacyScanResult {
  clean: boolean
  issues: PrivacyIssue[]
}


export interface PrivacyIssue {
  engram_id: string
  type: 'secret' | 'private_visibility' | 'personal_path' | 'email' | 'ip_address' | 'prompt_injection'
    /** A file the scan could not read as a plain file: a link, a special file, one past the size or count limit. Blocks install. */
    | 'unscannable'
    /** An email address in an identity field (`attribution.asserted_by`, `on_behalf_of`). Informational: blocks nothing. */
    | 'names_people'
  detail: string
  /** The field the finding came from (`rationale`, `structured_data.note`, `tags[2]`), when the scan read a record. */
  path?: string
  /**
   * Why an `unscannable` file could not be scanned (only on that type); the
   * install gate reads this, not `detail`. Links, special files or a truncated
   * walk mean the pack hides something: install refuses. Oversize or unreadable
   * plain files are reported and not copied; for `provenance/` records they must
   * not abort the install (provenance profile §5.4.2).
   */
  unscannable_reason?: 'symlink' | 'special' | 'entry_limit' | 'oversize' | 'read_error'
  /**
   * For `private_visibility` on a pack: `true` when the shipped file says
   * `visibility: private` itself (refused at install, §5.6.1 step 2); `false`
   * when the field was absent and the schema default made it private here.
   * Unset for scans that do not come from a pack file.
   */
  declared?: boolean
}


/**
 * Strip fields that let a third-party pack engram override the host's behavior:
 * `pinned` (bypasses the relevance gate: always injected) and a `locked`
 * commitment (resists dedup/correction). Returns sanitized engrams plus a count
 * for EACH field changed.
 *
 * Both counts exist because ENGRAM-STANDARD-v1 §5.6.1 step 3 and §5.6.5 require
 * a consumer to report how many engrams it neutralized AND which field it
 * changed.
 */
export function sanitizePackEngrams(engrams: Engram[]): {
  engrams: Engram[]
  pinnedStripped: number
  lockedDowngraded: number
  changed: boolean
} {
  let pinnedStripped = 0
  let lockedDowngraded = 0
  let changed = false
  const out = engrams.map(e => {
    const c = { ...e } as Record<string, unknown>
    if (c.pinned === true) { pinnedStripped++; changed = true }
    if ('pinned' in c) delete c.pinned
    // The tier and priority travel WITH `pinned` and must go with it. They are
    // inert while selection filters on `pinned === true`, but leaving a pack's
    // `pinned_tier: 'hard'` and `pinned_priority: 9999` in the store means the
    // next change that pins an engram for any other reason silently adopts a
    // third party's claim on the hard tier, which is guaranteed injection and
    // bypasses the per-pack and per-domain fairness caps. Any host-overriding
    // field added beside `pinned` must be added here too.
    if ('pinned_tier' in c) { delete c.pinned_tier; changed = true }
    if ('pinned_priority' in c) { delete c.pinned_priority; changed = true }
    if (c.commitment === 'locked') {
      c.commitment = 'decided'
      delete c.locked_at
      delete c.locked_reason
      lockedDowngraded++
      changed = true
    }
    return c as unknown as Engram
  })
  return { engrams: out, pinnedStripped, lockedDowngraded, changed }
}



/**
 * Does the pack privacy scan read this text as containing an email address?
 * Exposed so a surface can say so at the moment a value is chosen.
 */
export function containsEmail(text: string): boolean {
  return EMAIL_RE.test(text)
}


// Top-level fields whose PERSONAL-DATA and INFRASTRUCTURE findings are not
// reported: exportPack strips these (relations/associations/knowledge_anchors
// never reach an exported pack), or they are internal bookkeeping that would
// only cause false rejections (local paths inside knowledge_anchors, the id).
// A credential and instruction-override text are reported in every field,
// these included (an anchor's snippet is shown to the agent), and so is a
// walk that stopped at the size cap.
export const SECRET_SCAN_EXCLUDE = new Set<string>([
  'relations', 'associations', 'knowledge_anchors', 'activation',
  'embedding', 'id', 'created', 'updated', 'last_accessed',
])


/** An informational issue: it is reported, and it holds nothing back. */
export function isBlockingPrivacyIssue(issue: PrivacyIssue): boolean {
  return issue.type !== 'names_people'
}


const where = (f: RecordFinding): string => (f.in === 'key' ? `the key name at ${f.path}` : f.path)

/**
 * One scan finding as a pack privacy issue, or null when the pack scan does
 * not report it. `label` is what the issue is filed against: an engram id, or
 * a file name for the entries of engrams.yaml that did not load as engrams.
 */
export function privacyIssueFor(label: string, f: RecordFinding): PrivacyIssue | null {
  const base = { engram_id: label, path: f.path }
  const excluded = SECRET_SCAN_EXCLUDE.has(f.field)
  switch (f.kind) {
    // Never exempt: a token is a token wherever it sits, and a record that
    // was not read to the end cannot be certified clean.
    case 'credential':
    case 'scan_truncated':
      return { ...base, type: 'secret', detail: `${f.pattern}: ${f.match} (in ${where(f)})` }
    case 'sensitive':
      return excluded ? null : { ...base, type: 'secret', detail: `${f.pattern}: ${f.match} (in ${where(f)})` }
    case 'injection':
      return { ...base, type: 'prompt_injection', detail: `${f.pattern}: "${f.match}" (in ${where(f)})` }
    case 'names_people':
      return { ...base, type: 'names_people', detail: `Names a person: ${f.match} (in ${where(f)})` }
    case 'pii':
      if (excluded) return null
      if (f.pattern === 'personal_path') return { ...base, type: 'personal_path', detail: `Contains personal path: ${f.match} (in ${where(f)})` }
      if (f.pattern === 'email') return { ...base, type: 'email', detail: `Contains email: ${f.match} (in ${where(f)})` }
      return { ...base, type: 'ip_address', detail: `Contains private IP: ${f.match} (in ${where(f)})` }
  }
}


export function scanPrivacy(engrams: Engram[]): PrivacyScanResult {
  const issues: PrivacyIssue[] = []

  for (const e of engrams) {
    // Check visibility: private engrams must never be exported, and a pack
    // that ships one is refused at install (§5.6.1 step 2). Record the flag but
    // DON'T skip the rest of the scan: the refusal names every finding at once,
    // and a pack must not be able to use visibility:private to keep secrets or
    // injection text out of the report.
    // An engram with no visibility field counts as private: nobody cleared it.
    if (effectiveVisibility(e) === 'private') {
      issues.push({
        engram_id: e.id,
        type: 'private_visibility',
        detail: `Engram marked as private — excluded from export, still scanned`,
      })
    }

    // One walk over the whole engram: every value and every key name, each
    // read on its own, for credentials, infrastructure, instruction-override
    // text and personal data alike. Nothing is enumerated, so `tags`,
    // `structured_data`, `contraindications` and any field added later are
    // covered; nothing is glued together, so no finding is made of two
    // neighbouring fields. The walk carries the size cap and reports a record
    // it could not read to the end as `scan_truncated`.
    for (const finding of scanRecord(e)) {
      const issue = privacyIssueFor(e.id, finding)
      if (issue) issues.push(issue)
    }
  }

  // A pack that names its authors is an ordinary pack: `names_people` is
  // listed, and does not make the scan unclean.
  return { clean: !issues.some(isBlockingPrivacyIssue), issues }
}
